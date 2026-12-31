import Database from "better-sqlite3";
import { AsyncLocalStorage } from "node:async_hooks";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { assertPathAllowed } from "../security/path-allowlist";
import { redactEmailAddresses, redactSecrets } from "../security/secret-redactor";
import { isLegoRoboticsClassCodePure } from "../checkpoint/competency-specs";
import "../spck/spck-ui-helpers";
import {
  normalizeVietnameseName as _normalizeVietnameseName,
  normalizeVietnameseNamePreserveTones as _normalizeVietnameseNamePreserveTones,
  stripVietnameseDiacritics as _stripVietnameseDiacritics,
} from "../utils/vietnamese-match";
import {
  GOOGLE_FORM_DEFAULT_CAMPUS_AUTO_MAP_JSON,
  GOOGLE_FORM_DEFAULT_CLASS_CODE_QUESTION,
  GOOGLE_FORM_DEFAULT_PROFILE_KEY,
  GOOGLE_FORM_DEFAULT_PROFILE_LABEL,
  GOOGLE_FORM_DEFAULT_STUDENT_NAME_QUESTION,
  MAX_GOOGLE_FORM_STUDENTS_PER_BATCH,
  type GoogleFormBatchDto,
  type GoogleFormBatchStatus,
  type GoogleFormExecutionMode,
  type GoogleFormFieldType,
  type GoogleFormMappingDto,
  type GoogleFormMappingInput,
  type GoogleFormObligationResolution,
  type GoogleFormOverlapConflict,
  type GoogleFormProfileDto,
  type GoogleFormReconcileStatus,
  type GoogleFormSubmissionDto,
  type GoogleFormSubmissionStatus,
  isGoogleFormBatchStatus,
  isGoogleFormExecutionMode,
  isGoogleFormFieldType,
  isGoogleFormReconcileStatus,
  isGoogleFormSubmissionStatus,
} from "../google-form/types";
import { validatePeriodKey } from "../google-form/idempotency";
const sharedStripDiacritics = typeof _stripVietnameseDiacritics === "function" ? _stripVietnameseDiacritics : (console as any).__mindxVietnameseMatch?.stripVietnameseDiacritics;
const sharedNormViName = typeof _normalizeVietnameseName === "function" ? _normalizeVietnameseName : (console as any).__mindxVietnameseMatch?.normalizeVietnameseName;
const sharedNormViNamePreserveTones: (name: string) => string =
  typeof _normalizeVietnameseNamePreserveTones === "function"
    ? _normalizeVietnameseNamePreserveTones
    : (console as any).__mindxVietnameseMatch?.normalizeVietnameseNamePreserveTones ||
      ((name: string) =>
        String(name || "")
          .normalize("NFC")
          .trim()
          .toLowerCase()
          .replace(/\s+/g, " "));

let dbInstance: Database.Database | null = null;
let dbInstancePathKey: string | null = null;

/**
 * Calculates SHA-256 hash of a text string or Buffer.
 * Used for content integrity verification and drift detection.
 */
export function calculateSha256(content: string | Buffer): string {
  return crypto.createHash("sha256").update(content).digest("hex");
}

/**
 * Compares current content against previously saved contentHash.
 * Returns true if matching (no drift), false if content was edited after approval.
 */
export function verifyContentIntegrity(content: string, expectedHash?: string | null): boolean {
  if (!expectedHash) return false;
  return calculateSha256(content) === expectedHash;
}

export function runImmediateTransaction<T>(db: Database.Database, fn: () => T): T {
  if (typeof (db as any).transaction !== "function") {
    return fn();
  }
  const tx = db.transaction(fn);
  return db.inTransaction ? tx() : tx.immediate();
}

function computeRawConfiguredDbPath(): string {
  const customDbPath = process.env.MINDX_DB_PATH?.trim();
  if (customDbPath) {
    return path.resolve(process.cwd(), customDbPath);
  }
  const customDataDir = process.env.MINDX_DATA_DIR?.trim();
  if (customDataDir) {
    return path.join(path.resolve(process.cwd(), customDataDir), "mindx_bot.db");
  }
  return path.resolve(process.cwd(), "data", "mindx_bot.db");
}

/**
 * Resolves the active SQLite DB path with strict Path Allowlist enforcement.
 * Priority: `MINDX_DB_PATH` > `MINDX_DATA_DIR/mindx_bot.db` > `data/mindx_bot.db`.
 * Fails closed via `assertPathAllowed` so misconfigured isolated runs never silently
 * fall back to production `data/mindx_bot.db`.
 */
export function resolveConfiguredDbPath(): string {
  return assertPathAllowed(computeRawConfiguredDbPath());
}

/**
 * Returns the SQLite Database instance, initializing tables if needed.
 */
export function getDb(): Database.Database {
  const rawDesiredPath = computeRawConfiguredDbPath();
  const desiredPathKey =
    process.platform === "win32" ? rawDesiredPath.toLowerCase() : rawDesiredPath;
  if (dbInstance && dbInstancePathKey === desiredPathKey) {
    return dbInstance;
  }

  const dbPath = assertPathAllowed(rawDesiredPath);
  const dbDir = assertPathAllowed(path.dirname(dbPath));
  if (!fs.existsSync(dbDir)) {
    fs.mkdirSync(dbDir, { recursive: true });
  }

  let db: Database.Database | null = null;
  try {
    db = new Database(dbPath);

    // Performance & safety pragmas
    db.pragma("journal_mode = WAL");
    db.pragma("foreign_keys = ON");
    db.pragma("busy_timeout = 5000");

    initSchema(db);
  } catch (err) {
    if (db) {
      try {
        db.close();
      } catch {
        // ignore close errors on failed init
      }
    }
    throw err;
  }

  if (dbInstance) {
    closeDb();
  }
  dbInstance = db;
  dbInstancePathKey = desiredPathKey;
  return dbInstance;
}

export function closeDb(): void {
  if (dbInstance) {
    try {
      dbInstance.close();
    } catch {
      // ignore close errors
    }
    dbInstance = null;
  }
  dbInstancePathKey = null;
}

/**
 * Creates tables and indexes if they do not exist.
 */
function initSchema(db: Database.Database) {
  db.exec(`
    -- 1. classes_sessions
    CREATE TABLE IF NOT EXISTS classes_sessions (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      classId TEXT NOT NULL,
      className TEXT NOT NULL,
      sessionId TEXT NOT NULL,
      sessionNumber INTEGER NOT NULL,
      topic TEXT DEFAULT '',
      date TEXT DEFAULT '',
      lmsTopic TEXT DEFAULT '',
      topicSource TEXT DEFAULT '',
      lmsSlotId TEXT DEFAULT '',
      scheduledDate TEXT DEFAULT '',
      startTime TEXT DEFAULT '',
      endTime TEXT DEFAULT '',
      createdAt TEXT NOT NULL DEFAULT (datetime('now', 'localtime')),
      updatedAt TEXT NOT NULL DEFAULT (datetime('now', 'localtime')),
      UNIQUE(classId, sessionId)
    );
    CREATE INDEX IF NOT EXISTS idx_classes_sessions_class_session ON classes_sessions(classId, sessionId);

    -- 2. students
    CREATE TABLE IF NOT EXISTS students (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      studentId TEXT NOT NULL,
      classId TEXT NOT NULL,
      fullName TEXT NOT NULL,
      isActive INTEGER NOT NULL DEFAULT 1,
      avatarUrl TEXT DEFAULT '',
      lmsStudentId TEXT NOT NULL DEFAULT '',
      createdAt TEXT NOT NULL DEFAULT (datetime('now', 'localtime')),
      updatedAt TEXT NOT NULL DEFAULT (datetime('now', 'localtime')),
      UNIQUE(classId, studentId)
    );
    CREATE INDEX IF NOT EXISTS idx_students_class ON students(classId);

    -- 3. session_feedbacks
    CREATE TABLE IF NOT EXISTS session_feedbacks (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      classId TEXT NOT NULL,
      sessionId TEXT NOT NULL,
      studentId TEXT NOT NULL,
      attendanceStatus TEXT NOT NULL DEFAULT 'UNKNOWN',
      quickTagsJson TEXT DEFAULT '[]',
      teacherNote TEXT DEFAULT '',
      strengths TEXT DEFAULT '',
      improvements TEXT DEFAULT '',
      actionPlan TEXT DEFAULT '',
      finalText TEXT DEFAULT '',
      contentHash TEXT DEFAULT '',
      status TEXT NOT NULL DEFAULT 'DRAFT',
      verifiedAt TEXT DEFAULT NULL,
      errorMessage TEXT DEFAULT NULL,
      reconciliationAlert TEXT DEFAULT NULL,
      versionMetaJson TEXT DEFAULT '{}',
      checkpointDataJson TEXT DEFAULT '{}',
      createdAt TEXT NOT NULL DEFAULT (datetime('now', 'localtime')),
      updatedAt TEXT NOT NULL DEFAULT (datetime('now', 'localtime')),
      UNIQUE(classId, sessionId, studentId)
    );
    CREATE INDEX IF NOT EXISTS idx_session_feedbacks_lookup ON session_feedbacks(classId, sessionId, studentId);

    -- 4. homework_submissions
    CREATE TABLE IF NOT EXISTS homework_submissions (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      classId TEXT NOT NULL,
      sessionId TEXT NOT NULL,
      studentId TEXT NOT NULL,
      submissionId TEXT NOT NULL UNIQUE,
      originalFileName TEXT DEFAULT '',
      localFilePath TEXT DEFAULT '',
      fileHash TEXT DEFAULT '',
      parseStatus TEXT NOT NULL DEFAULT 'PENDING',
      parseErrorReason TEXT DEFAULT NULL,
      criteriaGradesJson TEXT DEFAULT '[]',
      calculatedScore INTEGER DEFAULT 0,
      teacherOverrideScore INTEGER DEFAULT NULL,
      decision TEXT NOT NULL DEFAULT 'GRADE',
      feedbackHtml TEXT DEFAULT '',
      contentHash TEXT DEFAULT '',
      status TEXT NOT NULL DEFAULT 'PENDING',
      verifiedAt TEXT DEFAULT NULL,
      errorMessage TEXT DEFAULT NULL,
      lmsSubmittedCount INTEGER DEFAULT NULL,
      lmsSubmittedAt TEXT DEFAULT NULL,
      lmsAttachmentsFingerprint TEXT DEFAULT NULL,
      lmsSubmissionStatus TEXT DEFAULT NULL,
      lmsColumnId TEXT DEFAULT NULL,
      lmsLessonId TEXT DEFAULT NULL,
      lessonKind TEXT DEFAULT NULL,
      createdAt TEXT NOT NULL DEFAULT (datetime('now', 'localtime')),
      updatedAt TEXT NOT NULL DEFAULT (datetime('now', 'localtime'))
    );
    CREATE INDEX IF NOT EXISTS idx_homework_submissions_lookup ON homework_submissions(classId, sessionId, studentId);
    CREATE INDEX IF NOT EXISTS idx_homework_submissions_subId ON homework_submissions(submissionId);

    -- 5. spck_uploads
    CREATE TABLE IF NOT EXISTS spck_uploads (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      classId TEXT NOT NULL,
      studentId TEXT NOT NULL,
      localFolderPath TEXT DEFAULT '',
      matchScore REAL DEFAULT 0.0,
      isConfirmedByTeacher INTEGER NOT NULL DEFAULT 0,
      projectTitle TEXT DEFAULT '',
      thumbnailPath TEXT DEFAULT '',
      screenshotsJson TEXT DEFAULT '[]',
      attachmentsJson TEXT DEFAULT '[]',
      youtubeUrlsJson TEXT DEFAULT '[]',
      relatedLinksJson TEXT DEFAULT '[]',
      teacherComment TEXT DEFAULT '',
      contentHash TEXT DEFAULT '',
      status TEXT NOT NULL DEFAULT 'DRAFT',
      verifiedAt TEXT DEFAULT NULL,
      errorMessage TEXT DEFAULT NULL,
      draftSeq INTEGER NOT NULL DEFAULT 0,
      sessionResultsJson TEXT DEFAULT '{}',
      baseProjectTitle TEXT DEFAULT '',
      hasLegacyUnknownSessionHistory INTEGER NOT NULL DEFAULT 0,
      legacyHistoryMetaJson TEXT DEFAULT '{}',
      historyCorrupted INTEGER NOT NULL DEFAULT 0,
      historyCorruptedReason TEXT DEFAULT NULL,
      approvedSessionNumber INTEGER DEFAULT NULL,
      pendingPortalConfirmation INTEGER NOT NULL DEFAULT 0,
      lastPreppedFolderDigest TEXT NOT NULL DEFAULT '',
      lastDriveUploadedDigest TEXT NOT NULL DEFAULT '',
      lastWebDeployedDigest TEXT NOT NULL DEFAULT '',
      lastGxGamesDeployedDigest TEXT NOT NULL DEFAULT '',
      gxGamesGameId TEXT NOT NULL DEFAULT '',
      gxGamesStudioId TEXT NOT NULL DEFAULT '',
      gxGamesLastVersion TEXT NOT NULL DEFAULT '',
      createdAt TEXT NOT NULL DEFAULT (datetime('now', 'localtime')),
      updatedAt TEXT NOT NULL DEFAULT (datetime('now', 'localtime')),
      UNIQUE(classId, studentId)
    );
    CREATE INDEX IF NOT EXISTS idx_spck_uploads_lookup ON spck_uploads(classId, studentId);

    -- 5b. spck_session_submissions (v2.7.0 per-session draft, approval & submission snapshot)
    CREATE TABLE IF NOT EXISTS spck_session_submissions (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      classId TEXT NOT NULL,
      studentId TEXT NOT NULL,
      sessionNumber INTEGER NOT NULL,
      stageNumber INTEGER NOT NULL DEFAULT 1,
      localFolderPath TEXT DEFAULT '',
      isConfirmedByTeacher INTEGER NOT NULL DEFAULT 0,
      projectTitle TEXT DEFAULT '',
      thumbnailPath TEXT DEFAULT '',
      screenshotsJson TEXT DEFAULT '[]',
      attachmentsJson TEXT DEFAULT '[]',
      youtubeUrlsJson TEXT DEFAULT '[]',
      relatedLinksJson TEXT DEFAULT '[]',
      teacherComment TEXT DEFAULT '',
      teacherNote TEXT DEFAULT '',
      quickTagsJson TEXT DEFAULT '[]',
      draftVersion INTEGER NOT NULL DEFAULT 1,
      isDraftInitialized INTEGER NOT NULL DEFAULT 1,
      draftStatus TEXT NOT NULL DEFAULT 'DRAFT',
      approvedContentHash TEXT DEFAULT '',
      approvedSnapshotJson TEXT DEFAULT '{}',
      approvedAt TEXT DEFAULT NULL,
      lastAttemptStatus TEXT DEFAULT NULL,
      lastAttemptHash TEXT DEFAULT '',
      lastAttemptAt TEXT DEFAULT NULL,
      lastErrorMessage TEXT DEFAULT NULL,
      lastVerifiedHash TEXT DEFAULT '',
      lastVerifiedAt TEXT DEFAULT NULL,
      lastVerifiedLmsWorkId TEXT DEFAULT NULL,
      lastVerifiedSnapshotJson TEXT DEFAULT '{}',
      missingLegacySnapshot INTEGER NOT NULL DEFAULT 0,
      driveUploadMetaJson TEXT NOT NULL DEFAULT '{}',
      createdAt TEXT NOT NULL DEFAULT (datetime('now', 'localtime')),
      updatedAt TEXT NOT NULL DEFAULT (datetime('now', 'localtime')),
      UNIQUE(classId, studentId, sessionNumber)
    );
    CREATE INDEX IF NOT EXISTS idx_spck_session_submissions_lookup
      ON spck_session_submissions(classId, studentId, sessionNumber);

    -- 5b2. spck_lms_write_receipts (v3.9.27 durable LMS write receipt immediately upon Create/Update returning lmsWorkId)
    CREATE TABLE IF NOT EXISTS spck_lms_write_receipts (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      classId TEXT NOT NULL,
      studentId TEXT NOT NULL,
      sessionNumber INTEGER NOT NULL,
      lmsWorkId TEXT NOT NULL,
      operation TEXT NOT NULL DEFAULT 'CREATE',
      submittedDraftVersion INTEGER DEFAULT NULL,
      submittedContentHash TEXT NOT NULL DEFAULT '',
      status TEXT NOT NULL DEFAULT 'UNVERIFIED',
      errorReason TEXT DEFAULT NULL,
      createdAt TEXT NOT NULL DEFAULT (datetime('now', 'localtime')),
      updatedAt TEXT NOT NULL DEFAULT (datetime('now', 'localtime')),
      UNIQUE(classId, studentId, sessionNumber)
    );
    CREATE INDEX IF NOT EXISTS idx_spck_lms_write_receipts_lookup
      ON spck_lms_write_receipts(classId, studentId, sessionNumber);

    -- 5c. spck_session14_evaluations (v2.9.0 Session 14 Course Final Evaluation & Demo Score)
    CREATE TABLE IF NOT EXISTS spck_session14_evaluations (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      classId TEXT NOT NULL,
      studentId TEXT NOT NULL,
      competencyJson TEXT DEFAULT '{}',
      competencyTotalScore REAL DEFAULT 0.0,
      competencySourceJson TEXT DEFAULT '{}',
      demoScoresJson TEXT DEFAULT '{}',
      demoTotalScore REAL DEFAULT 0.0,
      demoRawTotalScore REAL DEFAULT 0.0,
      demoSourcePath TEXT DEFAULT '',
      demoJudgeNote TEXT DEFAULT '',
      learnedFromMindx TEXT DEFAULT '',
      suggestionsFromMindx TEXT DEFAULT '',
      futureDirection TEXT DEFAULT '',
      awardRanking TEXT DEFAULT '',
      awardRankGrade INTEGER DEFAULT NULL,
      quickTagsJson TEXT DEFAULT '[]',
      teacherNote TEXT DEFAULT '',
      draftVersion INTEGER NOT NULL DEFAULT 1,
      status TEXT NOT NULL DEFAULT 'DRAFT',
      contentHash TEXT DEFAULT '',
      verifiedAt TEXT DEFAULT NULL,
      errorMessage TEXT DEFAULT NULL,
      createdAt TEXT NOT NULL DEFAULT (datetime('now', 'localtime')),
      updatedAt TEXT NOT NULL DEFAULT (datetime('now', 'localtime')),
      UNIQUE(classId, studentId)
    );
    CREATE INDEX IF NOT EXISTS idx_spck_session14_evaluations_lookup
      ON spck_session14_evaluations(classId, studentId);

    -- 5d. spck_session14_class_summaries (v3.6.0 Slot 14 Top Summary Draft & Verification)
    CREATE TABLE IF NOT EXISTS spck_session14_class_summaries (
      classId TEXT PRIMARY KEY,
      title TEXT NOT NULL DEFAULT '',
      bodyText TEXT NOT NULL DEFAULT '',
      summaryHtml TEXT NOT NULL DEFAULT '',
      isEditedByTeacher INTEGER NOT NULL DEFAULT 0,
      draftVersion INTEGER NOT NULL DEFAULT 1,
      status TEXT NOT NULL DEFAULT 'DRAFT',
      contentHash TEXT NOT NULL DEFAULT '',
      verifiedAt TEXT DEFAULT NULL,
      errorMessage TEXT DEFAULT NULL,
      updatedAt TEXT NOT NULL DEFAULT (datetime('now', 'localtime'))
    );

    -- 5e. lms_resource_upload_cache (v3.8.9 SHA-256 -> MindX resource CDN URL cache)
    CREATE TABLE IF NOT EXISTS lms_resource_upload_cache (
      sha256 TEXT PRIMARY KEY,
      fileSize INTEGER NOT NULL,
      ext TEXT NOT NULL DEFAULT '',
      remoteUrl TEXT NOT NULL,
      updatedAt TEXT NOT NULL DEFAULT (datetime('now', 'localtime'))
    );

    -- 6. job_logs
    CREATE TABLE IF NOT EXISTS job_logs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      jobId TEXT NOT NULL,
      jobType TEXT NOT NULL,
      classId TEXT DEFAULT NULL,
      sessionId TEXT DEFAULT NULL,
      studentId TEXT DEFAULT NULL,
      submissionId TEXT DEFAULT NULL,
      level TEXT NOT NULL DEFAULT 'INFO',
      message TEXT NOT NULL,
      detailsJson TEXT DEFAULT NULL,
      timestamp TEXT NOT NULL DEFAULT (datetime('now', 'localtime'))
    );
    CREATE INDEX IF NOT EXISTS idx_job_logs_job ON job_logs(jobId, timestamp);

    -- 7. score_matrix_cache
    CREATE TABLE IF NOT EXISTS score_matrix_cache (
      classId TEXT PRIMARY KEY,
      matrixJson TEXT NOT NULL DEFAULT '{}',
      updatedAt TEXT NOT NULL DEFAULT (datetime('now', 'localtime'))
    );

    -- 8. homework_submission_meta
    CREATE TABLE IF NOT EXISTS homework_submission_meta (
      submissionId TEXT PRIMARY KEY,
      gradedFileHash TEXT NOT NULL DEFAULT '',
      draftSeq INTEGER NOT NULL DEFAULT 0,
      fieldSeqJson TEXT NOT NULL DEFAULT '{}',
      draftVersion INTEGER NOT NULL DEFAULT 1
    );

    -- 9. teaching_final_projects (v3.2.0 Teaching Final Project & 5-Task Timeline)
    CREATE TABLE IF NOT EXISTS teaching_final_projects (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      classId TEXT NOT NULL UNIQUE,
      teachingProjectId INTEGER DEFAULT NULL,
      projectName TEXT NOT NULL DEFAULT '',
      startDate TEXT NOT NULL DEFAULT '',
      endDate TEXT NOT NULL DEFAULT '',
      description TEXT NOT NULL DEFAULT '',
      tasksJson TEXT NOT NULL DEFAULT '[]',
      studentsJson TEXT NOT NULL DEFAULT '[]',
      progressJson TEXT NOT NULL DEFAULT '{}',
      draftVersion INTEGER NOT NULL DEFAULT 1,
      status TEXT NOT NULL DEFAULT 'DRAFT',
      contentHash TEXT NOT NULL DEFAULT '',
      verifiedAt TEXT DEFAULT NULL,
      verifiedSnapshotJson TEXT DEFAULT '{}',
      errorMessage TEXT DEFAULT NULL,
      createdAt TEXT NOT NULL DEFAULT (datetime('now', 'localtime')),
      updatedAt TEXT NOT NULL DEFAULT (datetime('now', 'localtime'))
    );
    CREATE INDEX IF NOT EXISTS idx_teaching_final_projects_class ON teaching_final_projects(classId);

    -- 10. class_report_cards (v3.3.0 Teaching Report Card Snapshot & Manual Overrides)
    CREATE TABLE IF NOT EXISTS class_report_cards (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      classId TEXT NOT NULL UNIQUE,
      classCode TEXT NOT NULL DEFAULT '',
      lmsSnapshotJson TEXT NOT NULL DEFAULT '{}',
      manualOverridesJson TEXT NOT NULL DEFAULT '{}',
      selectedBtvnSessionsJson TEXT NOT NULL DEFAULT '[]',
      draftVersion INTEGER NOT NULL DEFAULT 1,
      status TEXT NOT NULL DEFAULT 'DRAFT',
      contentHash TEXT NOT NULL DEFAULT '',
      teachingSyncStatus TEXT NOT NULL DEFAULT 'NOT_SYNCED',
      teachingSyncedAt TEXT DEFAULT NULL,
      teachingVerifiedSnapshotJson TEXT NOT NULL DEFAULT '{}',
      errorMessage TEXT DEFAULT NULL,
      createdAt TEXT NOT NULL DEFAULT (datetime('now', 'localtime')),
      updatedAt TEXT NOT NULL DEFAULT (datetime('now', 'localtime'))
    );
    CREATE INDEX IF NOT EXISTS idx_class_report_cards_class ON class_report_cards(classId);

    -- 11. admin_center_classes (v3.5.0 Admin Campus Operations Hub - strictly isolated from Teacher classes_sessions)
    CREATE TABLE IF NOT EXISTS admin_center_classes (
      classCode TEXT PRIMARY KEY,
      centerCode TEXT NOT NULL DEFAULT '205ALHP',
      lmsClassId TEXT NOT NULL DEFAULT '',
      courseName TEXT NOT NULL DEFAULT '',
      blockType TEXT NOT NULL DEFAULT 'CODING',
      isMakeupClass INTEGER NOT NULL DEFAULT 0,
      status TEXT NOT NULL DEFAULT 'Running',
      startDate TEXT NOT NULL DEFAULT '',
      endDate TEXT NOT NULL DEFAULT '',
      currentSessionNumber INTEGER NOT NULL DEFAULT 0,
      currentSessionDate TEXT NOT NULL DEFAULT '',
      timeSlot TEXT NOT NULL DEFAULT '',
      mainTeacher TEXT NOT NULL DEFAULT '',
      assistantTeacher TEXT NOT NULL DEFAULT '',
      specialEvent TEXT NOT NULL DEFAULT '',
      activeStudentCount INTEGER NOT NULL DEFAULT 0,
      teachingStudentCount INTEGER NOT NULL DEFAULT 0,
      weeklyOpsJson TEXT NOT NULL DEFAULT '{}',
      btvnSummaryJson TEXT NOT NULL DEFAULT '{}',
      spckAuditJson TEXT NOT NULL DEFAULT '{}',
      spckTasksJson TEXT NOT NULL DEFAULT '{}',
      earlyWarningsJson TEXT NOT NULL DEFAULT '[]',
      lmsReportCardSnapshotJson TEXT NOT NULL DEFAULT '{}',
      btvnSyncStatus TEXT NOT NULL DEFAULT 'IDLE',
      btvnSyncedAt TEXT DEFAULT NULL,
      btvnLastError TEXT DEFAULT NULL,
      spckTasksSyncStatus TEXT NOT NULL DEFAULT 'IDLE',
      spckTasksSyncedAt TEXT DEFAULT NULL,
      spckTasksLastError TEXT DEFAULT NULL,
      lastScannedAt TEXT DEFAULT NULL,
      lastError TEXT DEFAULT NULL,
      updatedAt TEXT NOT NULL DEFAULT (datetime('now', 'localtime'))
    );
    CREATE INDEX IF NOT EXISTS idx_admin_center_classes_center ON admin_center_classes(centerCode, blockType, status);

    -- 12. admin_center_scan_runs (v3.5.0 Admin Campus Scan Audit Runs)
    CREATE TABLE IF NOT EXISTS admin_center_scan_runs (
      runId TEXT PRIMARY KEY,
      centerCode TEXT NOT NULL,
      scanScope TEXT NOT NULL,
      status TEXT NOT NULL,
      totalClasses INTEGER NOT NULL DEFAULT 0,
      scannedClasses INTEGER NOT NULL DEFAULT 0,
      failedClassesJson TEXT NOT NULL DEFAULT '[]',
      summaryJson TEXT NOT NULL DEFAULT '{}',
      startedAt TEXT NOT NULL DEFAULT (datetime('now', 'localtime')),
      finishedAt TEXT DEFAULT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_admin_center_scan_runs_center ON admin_center_scan_runs(centerCode, startedAt);

    -- 13. classroom_session_logs (v3.6.7 Interactive Classroom Manager: stars, medals & separate issue counts)
    CREATE TABLE IF NOT EXISTS classroom_session_logs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      classId TEXT NOT NULL,
      sessionNumber INTEGER NOT NULL,
      sessionId TEXT NOT NULL DEFAULT '',
      studentId TEXT NOT NULL,
      attendanceStatus TEXT NOT NULL DEFAULT 'PRESENT',
      stars INTEGER NOT NULL DEFAULT 0,
      medals INTEGER NOT NULL DEFAULT 0,
      praiseCountsJson TEXT NOT NULL DEFAULT '{}',
      issueCountsJson TEXT NOT NULL DEFAULT '{}',
      teacherQuickNote TEXT NOT NULL DEFAULT '',
      appliedToCommentAt TEXT DEFAULT NULL,
      appliedContentHash TEXT NOT NULL DEFAULT '',
      rowVer INTEGER NOT NULL DEFAULT 1,
      createdAt TEXT NOT NULL DEFAULT (datetime('now', 'localtime')),
      updatedAt TEXT NOT NULL DEFAULT (datetime('now', 'localtime')),
      UNIQUE(classId, sessionNumber, studentId)
    );
    CREATE INDEX IF NOT EXISTS idx_classroom_session_logs_lookup
      ON classroom_session_logs(classId, sessionNumber, studentId);
    CREATE INDEX IF NOT EXISTS idx_classroom_session_logs_class
      ON classroom_session_logs(classId);

    -- 14. demo_day_sessions (v3.8.0 Demo Day Stage & Preparation State — isolated from spck_uploads)
    CREATE TABLE IF NOT EXISTS demo_day_sessions (
      classId TEXT PRIMARY KEY,
      orderJson TEXT NOT NULL DEFAULT '[]',
      currentStudentId TEXT NOT NULL DEFAULT '',
      completedStudentIdsJson TEXT NOT NULL DEFAULT '[]',
      overridesJson TEXT NOT NULL DEFAULT '{}',
      rowVer INTEGER NOT NULL DEFAULT 1,
      createdAt TEXT NOT NULL DEFAULT (datetime('now', 'localtime')),
      updatedAt TEXT NOT NULL DEFAULT (datetime('now', 'localtime'))
    );

    -- 15. admin_teacher_directory (Đợt 2A — center-scoped verified LMS teacher directory)
    CREATE TABLE IF NOT EXISTS admin_teacher_directory (
      centerCode TEXT NOT NULL,
      lmsTeacherId TEXT NOT NULL,
      fullName TEXT NOT NULL,
      fullNameNormalizedTones TEXT NOT NULL,
      username TEXT NOT NULL DEFAULT '',
      workEmail TEXT NOT NULL DEFAULT '',
      isActive INTEGER NOT NULL DEFAULT 1,
      directoryRunId TEXT NOT NULL DEFAULT '',
      syncedAt TEXT NOT NULL,
      PRIMARY KEY(centerCode, lmsTeacherId)
    );
    CREATE INDEX IF NOT EXISTS idx_admin_teacher_directory_center_name
      ON admin_teacher_directory(centerCode, fullNameNormalizedTones, isActive);
    CREATE INDEX IF NOT EXISTS idx_admin_teacher_directory_center_username
      ON admin_teacher_directory(centerCode, username);

    -- 16. admin_teacher_identity_links (Đợt 2A — manually confirmed exact-tone name -> lmsTeacherId links)
    CREATE TABLE IF NOT EXISTS admin_teacher_identity_links (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      centerCode TEXT NOT NULL,
      exactNameTones TEXT NOT NULL,
      lmsTeacherId TEXT NOT NULL,
      confirmedBy TEXT NOT NULL DEFAULT 'local-admin',
      status TEXT NOT NULL DEFAULT 'ACTIVE',
      invalidatedReason TEXT DEFAULT NULL,
      confirmedAt TEXT NOT NULL,
      updatedAt TEXT NOT NULL,
      UNIQUE(centerCode, exactNameTones)
    );
    CREATE INDEX IF NOT EXISTS idx_admin_teacher_identity_links_center_status
      ON admin_teacher_identity_links(centerCode, status);
    CREATE INDEX IF NOT EXISTS idx_admin_teacher_identity_links_teacher
      ON admin_teacher_identity_links(centerCode, lmsTeacherId);

    -- 17. admin_center_scan_snapshots (Đợt 2A — immutable scan snapshots for reports, Delta & 0-PII CSV)
    CREATE TABLE IF NOT EXISTS admin_center_scan_snapshots (
      snapshotId TEXT PRIMARY KEY,
      runId TEXT NOT NULL UNIQUE,
      centerCode TEXT NOT NULL,
      scanScope TEXT NOT NULL,
      scanIncludeMakeup INTEGER NOT NULL DEFAULT 1,
      ruleVersion TEXT NOT NULL,
      sourceCompletenessJson TEXT NOT NULL DEFAULT '{}',
      kpisJson TEXT NOT NULL DEFAULT '{}',
      itemsJson TEXT NOT NULL DEFAULT '[]',
      classesJson TEXT NOT NULL DEFAULT '[]',
      bcnbVerifiedAt TEXT DEFAULT NULL,
      createdAt TEXT NOT NULL DEFAULT (datetime('now', 'localtime'))
    );
    CREATE INDEX IF NOT EXISTS idx_admin_center_scan_snapshots_lookup
      ON admin_center_scan_snapshots(centerCode, scanIncludeMakeup, ruleVersion, createdAt);

    -- 18. admin_scan_locks (Đợt 2B — lease lock with owner identity and monotonic fencing token)
    CREATE TABLE IF NOT EXISTS admin_scan_locks (
      lockKey TEXT PRIMARY KEY,
      centerCode TEXT NOT NULL,
      ownerId TEXT NOT NULL,
      ownerPid INTEGER NOT NULL,
      mode TEXT NOT NULL,
      fencingToken INTEGER NOT NULL DEFAULT 1,
      acquiredAt TEXT NOT NULL,
      leaseExpiresAt TEXT NOT NULL,
      heartbeatAt TEXT NOT NULL,
      releasedAt TEXT DEFAULT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_admin_scan_locks_center
      ON admin_scan_locks(centerCode, leaseExpiresAt);

    -- 19. admin_auto_sync_runs (Đợt 2B — scheduled auto-sync slot deduplication & run history)
    CREATE TABLE IF NOT EXISTS admin_auto_sync_runs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      centerCode TEXT NOT NULL,
      slotKey TEXT NOT NULL,
      status TEXT NOT NULL,
      reason TEXT NOT NULL DEFAULT '',
      runId TEXT DEFAULT NULL,
      includeMakeupClasses INTEGER NOT NULL DEFAULT 1,
      createdAt TEXT NOT NULL DEFAULT (datetime('now', 'localtime')),
      updatedAt TEXT NOT NULL DEFAULT (datetime('now', 'localtime')),
      UNIQUE(centerCode, slotKey)
    );
    CREATE INDEX IF NOT EXISTS idx_admin_auto_sync_runs_center
      ON admin_auto_sync_runs(centerCode, createdAt);

    -- 20. admin_email_preview_tokens (Đợt 2B — single-use TTL preview confirmation tokens, 0 raw emails stored)
    CREATE TABLE IF NOT EXISTS admin_email_preview_tokens (
      tokenSha256 TEXT PRIMARY KEY,
      kind TEXT NOT NULL,
      centerCode TEXT NOT NULL,
      snapshotId TEXT NOT NULL,
      mode TEXT NOT NULL DEFAULT 'official',
      previewDigest TEXT NOT NULL,
      payloadJson TEXT NOT NULL,
      expiresAt TEXT NOT NULL,
      consumedAt TEXT DEFAULT NULL,
      createdAt TEXT NOT NULL DEFAULT (datetime('now', 'localtime'))
    );
    CREATE INDEX IF NOT EXISTS idx_admin_email_preview_tokens_lookup
      ON admin_email_preview_tokens(centerCode, kind, expiresAt);

    -- 21. admin_email_audit_logs (Đợt 2B — durable email intent & audit ledger, 0 raw emails stored)
    CREATE TABLE IF NOT EXISTS admin_email_audit_logs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      auditUuid TEXT NOT NULL UNIQUE,
      kind TEXT NOT NULL,
      batchUuid TEXT DEFAULT NULL,
      centerCode TEXT NOT NULL,
      snapshotId TEXT NOT NULL,
      targetKey TEXT NOT NULL,
      recipientSha256 TEXT NOT NULL,
      previewTokenSha256 TEXT DEFAULT NULL,
      previewDigest TEXT NOT NULL,
      contentSha256 TEXT NOT NULL,
      csvSha256 TEXT DEFAULT NULL,
      mode TEXT NOT NULL DEFAULT 'official',
      deliveryStatus TEXT NOT NULL,
      acceptedCount INTEGER NOT NULL DEFAULT 0,
      rejectedCount INTEGER NOT NULL DEFAULT 0,
      issueCount INTEGER NOT NULL DEFAULT 0,
      errorMessage TEXT DEFAULT NULL,
      reconciledAt TEXT DEFAULT NULL,
      reconciledBy TEXT DEFAULT NULL,
      reconcileNote TEXT DEFAULT NULL,
      createdAt TEXT NOT NULL DEFAULT (datetime('now', 'localtime')),
      updatedAt TEXT NOT NULL DEFAULT (datetime('now', 'localtime'))
    );
    CREATE INDEX IF NOT EXISTS idx_admin_email_audit_logs_recipient_guard
      ON admin_email_audit_logs(centerCode, recipientSha256, deliveryStatus, createdAt);
    CREATE INDEX IF NOT EXISTS idx_admin_email_audit_logs_target_history
      ON admin_email_audit_logs(centerCode, targetKey, createdAt);

    -- 22. google_form_profiles (Đợt 3A/3B — administrative Google Form profiles, versioned)
    CREATE TABLE IF NOT EXISTS google_form_profiles (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      profileKey TEXT NOT NULL UNIQUE,
      label TEXT NOT NULL,
      formId TEXT NOT NULL DEFAULT '',
      formUrl TEXT NOT NULL DEFAULT '',
      configVersion INTEGER NOT NULL DEFAULT 1,
      studentNameQuestion TEXT NOT NULL DEFAULT 'Tên của em là?',
      classCodeQuestion TEXT NOT NULL DEFAULT 'Mã lớp của em là?',
      campusAutoMapJson TEXT NOT NULL DEFAULT '{"VT":"Vũng Tàu - 205A Lê Hồng Phong"}',
      isActive INTEGER NOT NULL DEFAULT 1,
      createdAt TEXT NOT NULL DEFAULT (datetime('now','localtime')),
      updatedAt TEXT NOT NULL DEFAULT (datetime('now','localtime'))
    );

    -- 23. google_form_mappings (Đợt 3A/3B — strictly 0 self-assessment default rows seeded!)
    CREATE TABLE IF NOT EXISTS google_form_mappings (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      profileId INTEGER NOT NULL,
      configVersion INTEGER NOT NULL,
      question TEXT NOT NULL,
      fieldType TEXT NOT NULL,
      value TEXT NOT NULL,
      sortOrder INTEGER NOT NULL DEFAULT 0,
      createdAt TEXT NOT NULL DEFAULT (datetime('now','localtime')),
      updatedAt TEXT NOT NULL DEFAULT (datetime('now','localtime'))
    );
    CREATE INDEX IF NOT EXISTS idx_google_form_mappings_profile_ver
      ON google_form_mappings(profileId, configVersion, sortOrder, id);

    -- 24. google_form_request_keys (Đợt 3B — Tier-1 browser double-click idempotency lock)
    CREATE TABLE IF NOT EXISTS google_form_request_keys (
      requestKeySha256 TEXT PRIMARY KEY,
      executionMode TEXT NOT NULL,
      payloadHash TEXT NOT NULL,
      batchId TEXT NOT NULL,
      expiresAt TEXT NOT NULL,
      createdAt TEXT NOT NULL DEFAULT (datetime('now','localtime'))
    );
    CREATE INDEX IF NOT EXISTS idx_google_form_request_keys_expires
      ON google_form_request_keys(expiresAt);

    -- 25. google_form_batches (Đợt 3B — Tier-2 frozen approved batch snapshots + cross-process lease)
    CREATE TABLE IF NOT EXISTS google_form_batches (
      batchId TEXT PRIMARY KEY,
      profileId INTEGER NOT NULL,
      formId TEXT NOT NULL,
      formUrl TEXT NOT NULL,
      configVersion INTEGER NOT NULL,
      periodKey TEXT NOT NULL,
      executionMode TEXT NOT NULL,
      approvedSnapshotHash TEXT NOT NULL,
      approvedPayloadJson TEXT NOT NULL,
      status TEXT NOT NULL,
      totalRows INTEGER NOT NULL DEFAULT 0,
      completedRows INTEGER NOT NULL DEFAULT 0,
      startedAt TEXT DEFAULT NULL,
      finishedAt TEXT DEFAULT NULL,
      ownerId TEXT DEFAULT NULL,
      ownerPid INTEGER DEFAULT NULL,
      leaseExpiresAt TEXT DEFAULT NULL,
      heartbeatAt TEXT DEFAULT NULL,
      createdAt TEXT NOT NULL DEFAULT (datetime('now','localtime')),
      updatedAt TEXT NOT NULL DEFAULT (datetime('now','localtime'))
    );
    CREATE INDEX IF NOT EXISTS idx_google_form_batches_lookup
      ON google_form_batches(formId, periodKey, executionMode, createdAt);

    -- 26. google_form_submissions (Đợt 3B — Tier-3 per-student submission ledger + partial unique lock)
    CREATE TABLE IF NOT EXISTS google_form_submissions (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      submissionUuid TEXT NOT NULL UNIQUE,
      batchId TEXT NOT NULL,
      executionMode TEXT NOT NULL,
      formId TEXT NOT NULL,
      periodKey TEXT NOT NULL,
      actualClassId TEXT NOT NULL,
      actualClassCode TEXT NOT NULL,
      obligationClassId TEXT NOT NULL,
      lmsStudentId TEXT NOT NULL,
      studentName TEXT NOT NULL,
      status TEXT NOT NULL,
      httpStatus INTEGER DEFAULT NULL,
      confirmationMatched INTEGER NOT NULL DEFAULT 0,
      message TEXT NOT NULL DEFAULT '',
      screenshotPath TEXT DEFAULT NULL,
      hiddenAt TEXT DEFAULT NULL,
      createdAt TEXT NOT NULL DEFAULT (datetime('now','localtime')),
      updatedAt TEXT NOT NULL DEFAULT (datetime('now','localtime'))
    );
    CREATE UNIQUE INDEX IF NOT EXISTS uq_google_form_sub_active_lock
      ON google_form_submissions(executionMode, formId, periodKey, obligationClassId, lmsStudentId)
      WHERE status IN ('SUBMITTING', 'SUCCESS', 'UNKNOWN');
    CREATE INDEX IF NOT EXISTS idx_google_form_sub_student_lookup
      ON google_form_submissions(formId, periodKey, lmsStudentId, status);
    CREATE INDEX IF NOT EXISTS idx_google_form_sub_batch_id
      ON google_form_submissions(batchId, id);

    -- 27. student_progress_ai_summaries (v3.9.75 — Scoped optional AI progress summary cache)
    CREATE TABLE IF NOT EXISTS student_progress_ai_summaries (
      teacherScopeKey TEXT NOT NULL,
      classId TEXT NOT NULL,
      studentId TEXT NOT NULL,
      upToSessionNumber INTEGER NOT NULL,
      templateVersion TEXT NOT NULL,
      historyFingerprint TEXT NOT NULL,
      excerptHash TEXT NOT NULL,
      summaryJson TEXT NOT NULL,
      updatedAt TEXT NOT NULL,
      PRIMARY KEY (teacherScopeKey, classId, studentId, upToSessionNumber)
    );
    CREATE INDEX IF NOT EXISTS idx_student_progress_ai_summaries_lookup
      ON student_progress_ai_summaries(classId, studentId);
  `);

  // Seed exactly 1 default administrative Google Form profile ONLY when table is empty.
  // formUrl and formId are strictly empty by default; 0 mapping rows are seeded.
  try {
    const gfProfileCountRow = db
      .prepare(`SELECT COUNT(*) AS cnt FROM google_form_profiles`)
      .get() as { cnt?: number } | undefined;
    if (Number(gfProfileCountRow?.cnt ?? 0) === 0) {
      db.prepare(`
        INSERT OR IGNORE INTO google_form_profiles (
          profileKey, label, formId, formUrl, configVersion,
          studentNameQuestion, classCodeQuestion, campusAutoMapJson, isActive
        )
        VALUES (?, ?, '', '', 1, ?, ?, ?, 1)
      `).run(
        GOOGLE_FORM_DEFAULT_PROFILE_KEY,
        GOOGLE_FORM_DEFAULT_PROFILE_LABEL,
        GOOGLE_FORM_DEFAULT_STUDENT_NAME_QUESTION,
        GOOGLE_FORM_DEFAULT_CLASS_CODE_QUESTION,
        GOOGLE_FORM_DEFAULT_CAMPUS_AUTO_MAP_JSON
      );
    }
  } catch {}

  try {
    const gfbCols = db
      .prepare(`PRAGMA table_info(google_form_batches)`)
      .all() as Array<{ name: string }>;
    if (gfbCols.length > 0) {
      if (!gfbCols.some((c) => c.name === "ownerId")) {
        db.exec(`ALTER TABLE google_form_batches ADD COLUMN ownerId TEXT DEFAULT NULL`);
      }
      if (!gfbCols.some((c) => c.name === "ownerPid")) {
        db.exec(`ALTER TABLE google_form_batches ADD COLUMN ownerPid INTEGER DEFAULT NULL`);
      }
      if (!gfbCols.some((c) => c.name === "leaseExpiresAt")) {
        db.exec(`ALTER TABLE google_form_batches ADD COLUMN leaseExpiresAt TEXT DEFAULT NULL`);
      }
      if (!gfbCols.some((c) => c.name === "heartbeatAt")) {
        db.exec(`ALTER TABLE google_form_batches ADD COLUMN heartbeatAt TEXT DEFAULT NULL`);
      }
    }
  } catch {}

  try {
    const csCols = db.prepare(`PRAGMA table_info(classes_sessions)`).all() as Array<{ name: string }>;
    if (csCols.length > 0) {
      if (!csCols.some((c) => c.name === "lmsTopic")) {
        db.exec(`ALTER TABLE classes_sessions ADD COLUMN lmsTopic TEXT DEFAULT ''`);
      }
      if (!csCols.some((c) => c.name === "topicSource")) {
        db.exec(`ALTER TABLE classes_sessions ADD COLUMN topicSource TEXT DEFAULT ''`);
      }
      if (!csCols.some((c) => c.name === "lmsSlotId")) {
        db.exec(`ALTER TABLE classes_sessions ADD COLUMN lmsSlotId TEXT DEFAULT ''`);
      }
      if (!csCols.some((c) => c.name === "scheduledDate")) {
        db.exec(`ALTER TABLE classes_sessions ADD COLUMN scheduledDate TEXT DEFAULT ''`);
      }
      if (!csCols.some((c) => c.name === "startTime")) {
        db.exec(`ALTER TABLE classes_sessions ADD COLUMN startTime TEXT DEFAULT ''`);
      }
      if (!csCols.some((c) => c.name === "endTime")) {
        db.exec(`ALTER TABLE classes_sessions ADD COLUMN endTime TEXT DEFAULT ''`);
      }
    }
  } catch {}

  try {
    const cols = db.prepare(`PRAGMA table_info(session_feedbacks)`).all() as Array<{ name: string }>;
    if (cols.length > 0 && !cols.some((c) => c.name === "versionMetaJson")) {
      db.exec(`ALTER TABLE session_feedbacks ADD COLUMN versionMetaJson TEXT DEFAULT '{}'`);
    }
    if (cols.length > 0 && !cols.some((c) => c.name === "checkpointDataJson")) {
      db.exec(`ALTER TABLE session_feedbacks ADD COLUMN checkpointDataJson TEXT DEFAULT '{}'`);
    }
    if (cols.length > 0 && !cols.some((c) => c.name === "reconciliationAlert")) {
      db.exec(`ALTER TABLE session_feedbacks ADD COLUMN reconciliationAlert TEXT DEFAULT NULL`);
      migrateLegacyReconciliationAlerts(db);
    }
  } catch {}

  try {
    const spckCols = db.prepare(`PRAGMA table_info(spck_uploads)`).all() as Array<{ name: string }>;
    if (spckCols.length > 0 && !spckCols.some((c) => c.name === "draftSeq")) {
      db.exec(`ALTER TABLE spck_uploads ADD COLUMN draftSeq INTEGER NOT NULL DEFAULT 0`);
    }
    if (spckCols.length > 0 && !spckCols.some((c) => c.name === "sessionResultsJson")) {
      db.exec(`ALTER TABLE spck_uploads ADD COLUMN sessionResultsJson TEXT DEFAULT '{}'`);
    }
    if (spckCols.length > 0 && !spckCols.some((c) => c.name === "baseProjectTitle")) {
      db.exec(`ALTER TABLE spck_uploads ADD COLUMN baseProjectTitle TEXT DEFAULT ''`);
    }
    if (spckCols.length > 0 && !spckCols.some((c) => c.name === "hasLegacyUnknownSessionHistory")) {
      db.exec(`ALTER TABLE spck_uploads ADD COLUMN hasLegacyUnknownSessionHistory INTEGER NOT NULL DEFAULT 0`);
    }
    if (spckCols.length > 0 && !spckCols.some((c) => c.name === "legacyHistoryMetaJson")) {
      db.exec(`ALTER TABLE spck_uploads ADD COLUMN legacyHistoryMetaJson TEXT DEFAULT '{}'`);
    }
    if (spckCols.length > 0 && !spckCols.some((c) => c.name === "historyCorrupted")) {
      db.exec(`ALTER TABLE spck_uploads ADD COLUMN historyCorrupted INTEGER NOT NULL DEFAULT 0`);
    }
    if (spckCols.length > 0 && !spckCols.some((c) => c.name === "historyCorruptedReason")) {
      db.exec(`ALTER TABLE spck_uploads ADD COLUMN historyCorruptedReason TEXT DEFAULT NULL`);
    }
    if (spckCols.length > 0 && !spckCols.some((c) => c.name === "approvedSessionNumber")) {
      db.exec(`ALTER TABLE spck_uploads ADD COLUMN approvedSessionNumber INTEGER DEFAULT NULL`);
    }
    if (spckCols.length > 0 && !spckCols.some((c) => c.name === "pendingPortalConfirmation")) {
      db.exec(
        `ALTER TABLE spck_uploads ADD COLUMN pendingPortalConfirmation INTEGER NOT NULL DEFAULT 0`
      );
    }
    if (spckCols.length > 0 && !spckCols.some((c) => c.name === "lastPreppedFolderDigest")) {
      db.exec(
        `ALTER TABLE spck_uploads ADD COLUMN lastPreppedFolderDigest TEXT NOT NULL DEFAULT ''`
      );
    }
    if (spckCols.length > 0 && !spckCols.some((c) => c.name === "lastDriveUploadedDigest")) {
      db.exec(
        `ALTER TABLE spck_uploads ADD COLUMN lastDriveUploadedDigest TEXT NOT NULL DEFAULT ''`
      );
    }
    if (spckCols.length > 0 && !spckCols.some((c) => c.name === "lastWebDeployedDigest")) {
      db.exec(
        `ALTER TABLE spck_uploads ADD COLUMN lastWebDeployedDigest TEXT NOT NULL DEFAULT ''`
      );
    }
    if (spckCols.length > 0 && !spckCols.some((c) => c.name === "lastGxGamesDeployedDigest")) {
      db.exec(
        `ALTER TABLE spck_uploads ADD COLUMN lastGxGamesDeployedDigest TEXT NOT NULL DEFAULT ''`
      );
    }
    if (spckCols.length > 0 && !spckCols.some((c) => c.name === "gxGamesGameId")) {
      db.exec(
        `ALTER TABLE spck_uploads ADD COLUMN gxGamesGameId TEXT NOT NULL DEFAULT ''`
      );
    }
    if (spckCols.length > 0 && !spckCols.some((c) => c.name === "gxGamesStudioId")) {
      db.exec(
        `ALTER TABLE spck_uploads ADD COLUMN gxGamesStudioId TEXT NOT NULL DEFAULT ''`
      );
    }
    if (spckCols.length > 0 && !spckCols.some((c) => c.name === "gxGamesLastVersion")) {
      db.exec(
        `ALTER TABLE spck_uploads ADD COLUMN gxGamesLastVersion TEXT NOT NULL DEFAULT ''`
      );
    }
    try {
      const stuCols = db.prepare(`PRAGMA table_info(students)`).all() as Array<{ name: string }>;
      if (stuCols.length > 0 && !stuCols.some((c) => c.name === "lmsStudentId")) {
        db.exec(`ALTER TABLE students ADD COLUMN lmsStudentId TEXT NOT NULL DEFAULT ''`);
        db.exec(
          `UPDATE students SET lmsStudentId = studentId WHERE lmsStudentId = '' AND length(studentId) = 24 AND studentId NOT GLOB '*[^0-9a-fA-F]*'`
        );
      }
    } catch {}
    try {
      const spckSessCols = db
        .prepare(`PRAGMA table_info(spck_session_submissions)`)
        .all() as Array<{ name: string }>;
      if (spckSessCols.length > 0 && !spckSessCols.some((c) => c.name === "driveUploadMetaJson")) {
        db.exec(
          `ALTER TABLE spck_session_submissions ADD COLUMN driveUploadMetaJson TEXT NOT NULL DEFAULT '{}'`
        );
      }
    } catch {}
    migrateSpckSessionSubmissions(db);
  } catch {}

  try {
    const s14Cols = db.prepare(`PRAGMA table_info(spck_session14_evaluations)`).all() as Array<{ name: string }>;
    if (s14Cols.length > 0 && !s14Cols.some((c) => c.name === "awardRanking")) {
      db.exec(`ALTER TABLE spck_session14_evaluations ADD COLUMN awardRanking TEXT DEFAULT ''`);
    }
    if (s14Cols.length > 0 && !s14Cols.some((c) => c.name === "demoRawTotalScore")) {
      db.exec(`ALTER TABLE spck_session14_evaluations ADD COLUMN demoRawTotalScore REAL DEFAULT 0.0`);
    }
    if (s14Cols.length > 0 && !s14Cols.some((c) => c.name === "competencySourceJson")) {
      db.exec(`ALTER TABLE spck_session14_evaluations ADD COLUMN competencySourceJson TEXT DEFAULT '{}'`);
    }
    if (s14Cols.length > 0 && !s14Cols.some((c) => c.name === "awardRankGrade")) {
      db.exec(`ALTER TABLE spck_session14_evaluations ADD COLUMN awardRankGrade INTEGER DEFAULT NULL`);
    }
  } catch {}

  try {
    const s14SumCols = db
      .prepare(`PRAGMA table_info(spck_session14_class_summaries)`)
      .all() as Array<{ name: string }>;
    if (s14SumCols.length > 0 && !s14SumCols.some((c) => c.name === "draftVersion")) {
      db.exec(
        `ALTER TABLE spck_session14_class_summaries ADD COLUMN draftVersion INTEGER NOT NULL DEFAULT 1`
      );
    }
  } catch {}

  try {
    const hwCols = db.prepare(`PRAGMA table_info(homework_submissions)`).all() as Array<{ name: string }>;
    if (hwCols.length > 0 && !hwCols.some((c) => c.name === "lmsSubmittedCount")) {
      db.exec(`ALTER TABLE homework_submissions ADD COLUMN lmsSubmittedCount INTEGER DEFAULT NULL`);
    }
    if (hwCols.length > 0 && !hwCols.some((c) => c.name === "lmsSubmittedAt")) {
      db.exec(`ALTER TABLE homework_submissions ADD COLUMN lmsSubmittedAt TEXT DEFAULT NULL`);
    }
    if (hwCols.length > 0 && !hwCols.some((c) => c.name === "lmsAttachmentsFingerprint")) {
      db.exec(`ALTER TABLE homework_submissions ADD COLUMN lmsAttachmentsFingerprint TEXT DEFAULT NULL`);
    }
    if (hwCols.length > 0 && !hwCols.some((c) => c.name === "lmsSubmissionStatus")) {
      db.exec(`ALTER TABLE homework_submissions ADD COLUMN lmsSubmissionStatus TEXT DEFAULT NULL`);
    }
  } catch {}

  // Explicit, idempotent migration for v3.9.77 homework/checkpoint linkage columns (NO empty catch!)
  migrateHomeworkSubmissionLinkageColumns(db);

  try {
    const clsLogCols = db
      .prepare(`PRAGMA table_info(classroom_session_logs)`)
      .all() as Array<{ name: string }>;
    if (clsLogCols.length > 0 && !clsLogCols.some((c) => c.name === "appliedContentHash")) {
      db.exec(
        `ALTER TABLE classroom_session_logs ADD COLUMN appliedContentHash TEXT NOT NULL DEFAULT ''`
      );
    }
  } catch {}

  try {
    const hwMetaCols = db
      .prepare(`PRAGMA table_info(homework_submission_meta)`)
      .all() as Array<{ name: string }>;
    if (hwMetaCols.length > 0 && !hwMetaCols.some((c) => c.name === "draftVersion")) {
      db.exec(
        `ALTER TABLE homework_submission_meta ADD COLUMN draftVersion INTEGER NOT NULL DEFAULT 1`
      );
    }
  } catch {}
}

// ==========================================
// REPOSITORIES / DATA ACCESS HELPERS
// ==========================================

export interface ClassSessionRecord {
  id?: number;
  classId: string;
  className: string;
  sessionId: string;
  sessionNumber: number;
  topic?: string;
  date?: string;
  lmsTopic?: string;
  topicSource?: string;
  lmsSlotId?: string;
  scheduledDate?: string;
  startTime?: string;
  endTime?: string;
  /** Explicit flag to clear stale `date` when a future/rescheduled/cancelled session has no past attendance */
  clearDate?: boolean;
  /** Explicit flag to clear stale `scheduledDate` when a session is cancelled/unscheduled */
  clearScheduledDate?: boolean;
}

export const classSessionRepo = {
  upsert(record: ClassSessionRecord) {
    const db = getDb();
    const cleanDate = String(record.date ?? "").trim();
    const legacyFutureDate = String((record as any)?._scheduledFutureDate ?? "").trim();
    const hasScheduledDateInput =
      record.clearScheduledDate === true ||
      record.scheduledDate !== undefined ||
      legacyFutureDate.length > 0;
    const cleanScheduledDate =
      record.clearScheduledDate === true
        ? ""
        : record.scheduledDate !== undefined
          ? String(record.scheduledDate ?? "").trim()
          : legacyFutureDate;

    const hasStartTimeInput = record.startTime !== undefined;
    const hasEndTimeInput = record.endTime !== undefined;
    const hasLmsTopicInput = record.lmsTopic !== undefined;
    const hasTopicSourceInput = record.topicSource !== undefined;
    const hasLmsSlotIdInput = record.lmsSlotId !== undefined;

    const stmt = db.prepare(`
      INSERT INTO classes_sessions (
        classId, className, sessionId, sessionNumber, topic, date,
        lmsTopic, topicSource, lmsSlotId, scheduledDate, startTime, endTime, updatedAt
      )
      VALUES (
        @classId, @className, @sessionId, @sessionNumber, @topic, @date,
        @lmsTopic, @topicSource, @lmsSlotId, @scheduledDate, @startTime, @endTime, datetime('now', 'localtime')
      )
      ON CONFLICT(classId, sessionId) DO UPDATE SET
        className = excluded.className,
        sessionNumber = excluded.sessionNumber,
        topic = excluded.topic,
        date = CASE
          WHEN @clearDate = 1 THEN ''
          WHEN TRIM(COALESCE(excluded.date, '')) <> '' THEN excluded.date
          ELSE classes_sessions.date
        END,
        lmsTopic = CASE WHEN @hasLmsTopicInput = 1 THEN excluded.lmsTopic ELSE classes_sessions.lmsTopic END,
        topicSource = CASE WHEN @hasTopicSourceInput = 1 THEN excluded.topicSource ELSE classes_sessions.topicSource END,
        lmsSlotId = CASE WHEN @hasLmsSlotIdInput = 1 THEN excluded.lmsSlotId ELSE classes_sessions.lmsSlotId END,
        scheduledDate = CASE
          WHEN @clearScheduledDate = 1 THEN ''
          WHEN @hasScheduledDateInput = 1 THEN excluded.scheduledDate
          ELSE classes_sessions.scheduledDate
        END,
        startTime = CASE WHEN @hasStartTimeInput = 1 THEN excluded.startTime ELSE classes_sessions.startTime END,
        endTime = CASE WHEN @hasEndTimeInput = 1 THEN excluded.endTime ELSE classes_sessions.endTime END,
        updatedAt = datetime('now', 'localtime')
    `);
    return stmt.run({
      classId: record.classId,
      className: record.className,
      sessionId: record.sessionId,
      sessionNumber: record.sessionNumber,
      topic: record.topic ?? "",
      date: record.clearDate === true ? "" : cleanDate,
      lmsTopic: hasLmsTopicInput ? String(record.lmsTopic ?? "").trim() : "",
      topicSource: hasTopicSourceInput ? String(record.topicSource ?? "").trim() : "",
      lmsSlotId: hasLmsSlotIdInput ? String(record.lmsSlotId ?? "").trim() : "",
      scheduledDate: cleanScheduledDate,
      startTime: hasStartTimeInput ? String(record.startTime ?? "").trim() : "",
      endTime: hasEndTimeInput ? String(record.endTime ?? "").trim() : "",
      clearDate: record.clearDate === true ? 1 : 0,
      clearScheduledDate: record.clearScheduledDate === true ? 1 : 0,
      hasScheduledDateInput: hasScheduledDateInput ? 1 : 0,
      hasStartTimeInput: hasStartTimeInput ? 1 : 0,
      hasEndTimeInput: hasEndTimeInput ? 1 : 0,
      hasLmsTopicInput: hasLmsTopicInput ? 1 : 0,
      hasTopicSourceInput: hasTopicSourceInput ? 1 : 0,
      hasLmsSlotIdInput: hasLmsSlotIdInput ? 1 : 0,
    });
  },

  findByClass(classId: string): ClassSessionRecord[] {
    const db = getDb();
    return db
      .prepare(`SELECT * FROM classes_sessions WHERE classId = ? ORDER BY sessionNumber ASC`)
      .all(classId) as ClassSessionRecord[];
  },
};

export interface StudentRecord {
  id?: number;
  studentId: string;
  classId: string;
  fullName: string;
  isActive: number;
  avatarUrl?: string;
  lmsStudentId?: string;
}

export const studentRepo = {
  upsert(record: StudentRecord) {
    const db = getDb();
    const existing = db
      .prepare(`SELECT fullName, lmsStudentId FROM students WHERE classId = ? AND studentId = ?`)
      .get(record.classId, record.studentId) as
      | { fullName: string; lmsStudentId?: string | null }
      | undefined;

    const cleanStudentId = String(record.studentId || "").trim();
    const explicitLmsId = String(record.lmsStudentId ?? "").trim();
    const derivedLmsId =
      explicitLmsId || (/^[0-9a-f]{24}$/i.test(cleanStudentId) ? cleanStudentId : "");
    const existingLmsId = String(existing?.lmsStudentId ?? "").trim();

    if (existingLmsId && derivedLmsId && existingLmsId !== derivedLmsId) {
      throw new Error(
        `[studentRepo] Chặn gán lại mã LMS '${existingLmsId}' -> '${derivedLmsId}' cho học viên '${record.studentId}' ('${existing?.fullName || record.fullName}') trong lớp ${record.classId}.`
      );
    }

    // [K05 v3.9.38] Allow correcting fullName on an existing `STU_*` row ONLY when BOTH the stored
    // `existingLmsId` and incoming `derivedLmsId` are non-empty and strictly identical (same immutable
    // LMS student ID). Keep strict fail-closed name guard for unbound legacy `STU_*` rows or empty IDs.
    const sameImmutableLmsId = Boolean(
      existingLmsId &&
        derivedLmsId &&
        existingLmsId === derivedLmsId &&
        String(record.fullName || "").trim().length > 0
    );

    if (existing && /^STU_/i.test(cleanStudentId) && !sameImmutableLmsId) {
      // [v3.9.39 Item 07d] Preserve Vietnamese diacritics when comparing names without a matching
      // immutable LMS ID so distinct names sharing an ASCII slug (e.g. "Nguyễn Hòa" vs "Nguyễn Hoa")
      // cannot silently overwrite each other.
      const norm = (s: string) =>
        String(s || "")
          .normalize("NFC")
          .replace(/\s+/g, " ")
          .trim()
          .toLocaleLowerCase("vi-VN");
      if (norm(existing.fullName) !== norm(record.fullName)) {
        throw new Error(
          `[studentRepo] Chặn gán lại mã định danh tạm thời '${record.studentId}' của học viên '${existing.fullName}' sang học viên khác ('${record.fullName}') trong lớp ${record.classId}.`
        );
      }
    }

    const effectiveLmsId = existingLmsId || derivedLmsId;

    const stmt = db.prepare(`
      INSERT INTO students (studentId, classId, fullName, isActive, avatarUrl, lmsStudentId, updatedAt)
      VALUES (@studentId, @classId, @fullName, @isActive, @avatarUrl, @lmsStudentId, datetime('now', 'localtime'))
      ON CONFLICT(classId, studentId) DO UPDATE SET
        fullName = excluded.fullName,
        isActive = excluded.isActive,
        avatarUrl = excluded.avatarUrl,
        lmsStudentId = CASE
          WHEN TRIM(COALESCE(students.lmsStudentId, '')) <> '' THEN students.lmsStudentId
          WHEN TRIM(COALESCE(excluded.lmsStudentId, '')) <> '' THEN excluded.lmsStudentId
          ELSE students.lmsStudentId
        END,
        updatedAt = datetime('now', 'localtime')
    `);
    return stmt.run({
      studentId: record.studentId,
      classId: record.classId,
      fullName: record.fullName,
      isActive: record.isActive ?? 1,
      avatarUrl: record.avatarUrl ?? "",
      lmsStudentId: effectiveLmsId,
    });
  },

  findByClass(classId: string, onlyActive = true): StudentRecord[] {
    const db = getDb();
    const query = onlyActive
      ? `SELECT * FROM students WHERE classId = ? AND isActive = 1 ORDER BY fullName ASC`
      : `SELECT * FROM students WHERE classId = ? ORDER BY fullName ASC`;
    return db.prepare(query).all(classId) as StudentRecord[];
  },

  findOne(studentId: string, classId?: string): StudentRecord | undefined {
    const normalizedClassId = typeof classId === "string" ? classId.trim().toUpperCase() : "";
    const normalizedStudentId = typeof studentId === "string" ? studentId.trim() : "";
    if (!normalizedClassId || !normalizedStudentId) {
      return undefined;
    }
    const db = getDb();
    return db
      .prepare(`SELECT * FROM students WHERE classId = ? AND studentId = ?`)
      .get(normalizedClassId, normalizedStudentId) as StudentRecord | undefined;
  },
};

export interface FieldVersionMeta {
  ver: number;
  cid: string;
  rev: number;
}

export interface FeedbackVersionMeta {
  rowVer: number;
  fields: Record<string, FieldVersionMeta>;
}

export function parseFeedbackVersionMeta(raw?: string | null): FeedbackVersionMeta {
  if (!raw || typeof raw !== "string") {
    return { rowVer: 0, fields: {} };
  }
  try {
    const parsed = JSON.parse(raw);
    const rowVer =
      typeof parsed?.rowVer === "number" && Number.isFinite(parsed.rowVer) ? parsed.rowVer : 0;
    const fields =
      parsed?.fields && typeof parsed.fields === "object" && !Array.isArray(parsed.fields)
        ? { ...parsed.fields }
        : {};
    return { rowVer, fields };
  } catch {
    return { rowVer: 0, fields: {} };
  }
}

export interface SessionFeedbackRecord {
  id?: number;
  classId: string;
  sessionId: string;
  studentId: string;
  attendanceStatus?: "PRESENT" | "ABSENT" | "EXCUSED" | "LATE" | "UNKNOWN";
  quickTagsJson?: string;
  teacherNote?: string;
  strengths?: string;
  improvements?: string;
  actionPlan?: string;
  finalText?: string;
  contentHash?: string;
  status: "INSUFFICIENT_INFO" | "DRAFT" | "APPROVED" | "SAVING" | "VERIFIED" | "FAILED";
  verifiedAt?: string | null;
  errorMessage?: string | null;
  reconciliationAlert?: string | null;
  /** Explicit teacher-triggered dismissal of `reconciliationAlert` */
  clearReconciliationAlert?: boolean;
  versionMetaJson?: string;
  checkpointDataJson?: string;
}

export function isLegacyL15DriftErrorMessage(msg?: string | null): boolean {
  const text = String(msg || "").trim();
  if (!text) return false;
  return (
    /Nhận xét(?:\s+ngoài)?\s+trên\s+LMS\s+đã\s+thay\s+đổi/i.test(text) ||
    /Nhận xét\s+trên\s+LMS\s+đang\s+trống/i.test(text)
  );
}

export function migrateLegacyReconciliationAlerts(dbOverride?: Database.Database): number {
  const db = dbOverride || getDb();
  const rows = db
    .prepare(
      `SELECT classId, sessionId, studentId, errorMessage
       FROM session_feedbacks
       WHERE reconciliationAlert IS NULL
         AND status = 'DRAFT'
         AND errorMessage IS NOT NULL
         AND TRIM(errorMessage) <> ''`
    )
    .all() as Array<{
    classId: string;
    sessionId: string;
    studentId: string;
    errorMessage: string;
  }>;
  if (rows.length === 0) return 0;
  const upd = db.prepare(
    `UPDATE session_feedbacks
     SET reconciliationAlert = ?
     WHERE classId = ? AND sessionId = ? AND studentId = ? AND reconciliationAlert IS NULL`
  );
  let migrated = 0;
  for (const r of rows) {
    if (isLegacyL15DriftErrorMessage(r.errorMessage)) {
      const info = upd.run(r.errorMessage, r.classId, r.sessionId, r.studentId);
      migrated += info.changes;
    }
  }
  return migrated;
}

export interface ExtractCheckpointCoreOptions {
  isLego?: boolean;
  classId?: string | null;
}

function parseStrictCheckpointStarInt(rawVal: unknown): number | null {
  if (rawVal === null || rawVal === undefined || typeof rawVal === "boolean") return null;
  if (typeof rawVal === "number") {
    return Number.isInteger(rawVal) && rawVal >= 1 && rawVal <= 5 ? rawVal : null;
  }
  if (typeof rawVal === "string") {
    const trimmed = rawVal.trim();
    if (!trimmed) return null;
    const val = Number(trimmed);
    return Number.isInteger(val) && val >= 1 && val <= 5 ? val : null;
  }
  return null;
}

function parseStrictCheckpointTestScore(v: unknown): number | null {
  if (v === null || v === undefined || typeof v === "boolean" || v === "") return null;
  const cleaned = typeof v === "string" ? v.replace(",", ".").trim() : v;
  if (cleaned === "") return null;
  const n = Number(cleaned);
  if (!Number.isFinite(n) || n < 0) return null;
  let scaled = n;
  let wasAutoScaled = false;
  if (n > 10 && n <= 100) {
    scaled = n / 20;
    wasAutoScaled = true;
  } else if (n > 5 && n <= 10) {
    scaled = n / 2;
    wasAutoScaled = true;
  } else if (n > 100) {
    return null;
  }
  const clamped = Math.max(0, Math.min(5, scaled));
  return wasAutoScaled ? Math.round(clamped * 10) / 10 : Math.round(clamped * 100) / 100;
}

function resolveExtractCheckpointIsLego(
  parsedObj: Record<string, unknown>,
  classIdOrOpts?: string | ExtractCheckpointCoreOptions | null
): boolean {
  if (classIdOrOpts && typeof classIdOrOpts === "object") {
    if (typeof classIdOrOpts.isLego === "boolean") {
      return classIdOrOpts.isLego;
    }
    if (classIdOrOpts.classId && isLegoRoboticsClassCode(classIdOrOpts.classId)) {
      return true;
    }
    return Boolean(parsedObj.isLego);
  }
  if (typeof classIdOrOpts === "string" && isLegoRoboticsClassCode(classIdOrOpts)) {
    return true;
  }
  return Boolean(parsedObj.isLego);
}

export function extractCheckpointCoreFields(
  raw?: string | null,
  classIdOrOpts?: string | ExtractCheckpointCoreOptions | null
): {
  schemaVersion: 2;
  isLego: boolean;
  cpStage: 1 | 2 | null;
  theoryScore: number | null;
  practiceScore: number | null;
  competencyScores: Record<string, number> | null;
  theoryQuestionResults?: boolean[];
} | null {
  if (!raw || typeof raw !== "string") return null;
  try {
    const p = JSON.parse(raw);
    if (!p || typeof p !== "object" || Array.isArray(p)) return null;
    const isLego = resolveExtractCheckpointIsLego(p as Record<string, unknown>, classIdOrOpts);
    const cpStage = p.cpStage === 2 ? 2 : p.cpStage === 1 ? 1 : null;
    const theoryScore = parseStrictCheckpointTestScore(p.theoryScore);
    const practiceScore = parseStrictCheckpointTestScore(p.practiceScore);
    const activeKeys = isLego ? LEGO_COMPETENCY_KEYS : SESSION14_COMPETENCY_KEYS;
    let competencyScores: Record<string, number> | null = null;
    if (
      p.competencyScores &&
      typeof p.competencyScores === "object" &&
      !Array.isArray(p.competencyScores)
    ) {
      const canonicalComp: Record<string, number> = {};
      let allValid = true;
      for (const k of activeKeys) {
        const val = parseStrictCheckpointStarInt((p.competencyScores as Record<string, unknown>)[k]);
        if (val === null) {
          allValid = false;
          break;
        }
        canonicalComp[k] = val;
      }
      if (allValid) competencyScores = canonicalComp;
    }
    let theoryQuestionResults: boolean[] | undefined;
    if (
      Array.isArray(p.theoryQuestionResults) &&
      p.theoryQuestionResults.length > 0 &&
      p.theoryQuestionResults.length <= 50 &&
      p.theoryQuestionResults.every((x: unknown) => typeof x === "boolean")
    ) {
      theoryQuestionResults = [...(p.theoryQuestionResults as boolean[])];
    }
    if (
      cpStage === null &&
      theoryScore === null &&
      practiceScore === null &&
      competencyScores === null &&
      !theoryQuestionResults
    ) {
      return null;
    }
    return {
      schemaVersion: 2,
      isLego,
      cpStage,
      theoryScore,
      practiceScore,
      competencyScores,
      ...(theoryQuestionResults ? { theoryQuestionResults } : {}),
    };
  } catch {
    return null;
  }
}

export function extractCheckpointCoreSnapshotHash(
  raw?: string | null,
  classIdOrOpts?: string | ExtractCheckpointCoreOptions | null
): string {
  const core = extractCheckpointCoreFields(raw, classIdOrOpts);
  if (!core) return "";
  return calculateSha256(JSON.stringify(core));
}

export function extractLegacyV1CheckpointCoreSnapshotHash(raw?: string | null): string {
  if (!raw || typeof raw !== "string") return "";
  try {
    const p = JSON.parse(raw);
    if (!p || typeof p !== "object" || Array.isArray(p)) return "";
    const cpStage = p.cpStage === 2 ? 2 : p.cpStage === 1 ? 1 : null;
    const theoryScore = parseStrictCheckpointTestScore(p.theoryScore);
    const practiceScore = parseStrictCheckpointTestScore(p.practiceScore);
    let competencyScores: Record<string, number> | null = null;
    if (
      p.competencyScores &&
      typeof p.competencyScores === "object" &&
      !Array.isArray(p.competencyScores)
    ) {
      const canonicalComp: Record<string, number> = {};
      let allValid = true;
      for (const k of SESSION14_COMPETENCY_KEYS) {
        const val = parseStrictCheckpointStarInt((p.competencyScores as Record<string, unknown>)[k]);
        if (val === null) {
          allValid = false;
          break;
        }
        canonicalComp[k] = val;
      }
      if (allValid) competencyScores = canonicalComp;
    }
    if (
      cpStage === null &&
      theoryScore === null &&
      practiceScore === null &&
      competencyScores === null
    ) {
      return "";
    }
    return calculateSha256(
      JSON.stringify({ cpStage, theoryScore, practiceScore, competencyScores })
    );
  } catch {
    return "";
  }
}

/**
 * Verifies a stored `approvedSnapshotHash` against `raw` (`checkpointDataJson`).
 * - Matches canonical v2 hash (`schemaVersion: 2`, `isLego`, 7 LEGO keys or 9 standard keys).
 * - Safe backward-compatible migration for legacy v1 hashes:
 *   * Non-LEGO rows (`isLego === false`): accepts legacy v1 hash ONLY when provably equivalent
 *     (all 9 stars hashed identically, or both v1 and v2 have `competencyScores === null`).
 *   * LEGO rows (`isLego === true`): NEVER accepts legacy v1 hashes (v1 dropped 7-key LEGO stars
 *     to `null` or lacked `isLego` isolation -> invalidate approval safely while preserving teacher text).
 */
export function verifyCheckpointSnapshotHash(
  raw?: string | null,
  expectedHash?: string | null,
  classIdOrOpts?: string | ExtractCheckpointCoreOptions | null
): boolean {
  const expected = String(expectedHash || "").trim();
  if (!expected) return false;
  const v2Core = extractCheckpointCoreFields(raw, classIdOrOpts);
  if (!v2Core) return false;
  const v2Hash = calculateSha256(JSON.stringify(v2Core));
  if (v2Hash === expected) return true;
  if (v2Core.isLego) {
    return false;
  }
  const legacyV1Hash = extractLegacyV1CheckpointCoreSnapshotHash(raw);
  return Boolean(legacyV1Hash && legacyV1Hash === expected);
}

function extractApprovedSnapshotHashField(raw?: string | null): string {
  if (!raw || typeof raw !== "string") return "";
  try {
    const p = JSON.parse(raw);
    return typeof p?.approvedSnapshotHash === "string" ? p.approvedSnapshotHash : "";
  } catch {
    return "";
  }
}

export function computeFeedbackTextContextHash(raw?: string | null): string {
  return calculateSha256(String(raw ?? "").normalize("NFC").trim());
}

export function computeFeedbackQuickTagsHash(quickTagsOrJson: unknown): string {
  let arr: string[] = [];
  if (Array.isArray(quickTagsOrJson)) {
    arr = quickTagsOrJson.map((x) => String(x ?? "").normalize("NFC").trim()).filter(Boolean);
  } else if (typeof quickTagsOrJson === "string" && quickTagsOrJson.trim()) {
    try {
      const parsed = JSON.parse(quickTagsOrJson);
      if (Array.isArray(parsed)) {
        arr = parsed.map((x) => String(x ?? "").normalize("NFC").trim()).filter(Boolean);
      }
    } catch {
      arr = [];
    }
  }
  return calculateSha256(JSON.stringify(arr));
}

export interface FeedbackContextPins {
  expectedRowVer: number;
  expectedStatus: string;
  expectedReconciliationAlert: string | null;
  expectedDraftTextHash: string;
  expectedTeacherNoteHash: string;
  expectedQuickTagsHash: string;
  expectedAttendanceStatus: string;
  expectedCheckpointCoreHash: string;
}

export function computeFeedbackContextPins(
  record: Partial<SessionFeedbackRecord> | null | undefined,
  classId?: string | null
): FeedbackContextPins {
  const meta = parseFeedbackVersionMeta(record?.versionMetaJson);
  return {
    expectedRowVer: meta.rowVer,
    expectedStatus: String(record?.status || "").trim().toUpperCase(),
    expectedReconciliationAlert: record?.reconciliationAlert ?? null,
    expectedDraftTextHash: computeFeedbackTextContextHash(record?.finalText),
    expectedTeacherNoteHash: computeFeedbackTextContextHash(record?.teacherNote),
    expectedQuickTagsHash: computeFeedbackQuickTagsHash(record?.quickTagsJson ?? "[]"),
    expectedAttendanceStatus: String(record?.attendanceStatus || "UNKNOWN").trim().toUpperCase(),
    expectedCheckpointCoreHash: extractCheckpointCoreSnapshotHash(
      record?.checkpointDataJson,
      classId || record?.classId
    ),
  };
}

export interface ApplyAiProposalAtomicParams {
  classId: string;
  sessionId: string;
  studentId: string;
  strengths: string;
  improvements: string;
  actionPlan: string;
  finalText: string;
  status?: "DRAFT" | "WAITING_APPROVAL";
  clientInstanceId?: string;
  clientRev?: number;
  expectedRowVer?: number | null;
  expectedStatus?: string | null;
  expectedReconciliationAlert?: string | null;
  expectedDraftTextHash?: string | null;
  expectedTeacherNoteHash?: string | null;
  expectedQuickTagsHash?: string | null;
  expectedAttendanceStatus?: string | null;
  expectedCheckpointCoreHash?: string | null;
  fieldBaseMap?: Record<string, number> | null;
}

export interface ApplyAiProposalAtomicResult {
  applied: boolean;
  conflict?: boolean;
  reason?: string;
  versionMeta?: FeedbackVersionMeta;
  reconciliationAlert?: string | null;
  record?: SessionFeedbackRecord;
}

export const sessionFeedbackRepo = {
  upsert(record: SessionFeedbackRecord) {
    const db = getDb();

    // Check for content modification on previously APPROVED / VERIFIED records
    const existing = db
      .prepare(
        `SELECT status, contentHash, finalText, attendanceStatus, reconciliationAlert, versionMetaJson, checkpointDataJson
         FROM session_feedbacks
         WHERE classId = ? AND sessionId = ? AND studentId = ?`
      )
      .get(record.classId, record.sessionId, record.studentId) as
      | {
          status: string;
          contentHash: string;
          finalText: string;
          attendanceStatus: string;
          reconciliationAlert?: string | null;
          versionMetaJson?: string;
          checkpointDataJson?: string;
        }
      | undefined;

    let targetStatus = record.status || "DRAFT";
    let targetHash = record.contentHash ?? "";
    const targetCheckpointDataJson =
      record.checkpointDataJson !== undefined
        ? record.checkpointDataJson
        : existing?.checkpointDataJson ?? "{}";

    if (existing) {
      const textChanged = (record.finalText ?? "") !== existing.finalText;
      const prevCoreHash = extractCheckpointCoreSnapshotHash(
        existing.checkpointDataJson,
        record.classId
      );
      const nextCoreHash = extractCheckpointCoreSnapshotHash(
        targetCheckpointDataJson,
        record.classId
      );
      const cpChanged = record.checkpointDataJson !== undefined && nextCoreHash !== prevCoreHash;
      if (textChanged || cpChanged) {
        const newHash = calculateSha256(record.finalText ?? "");
        // If text or checkpoint scores/competency were modified after approval, demote back to DRAFT unless explicitly re-approved with new hashes
        if (targetStatus === "APPROVED" || targetStatus === "VERIFIED") {
          const nextApprovedSnap = extractApprovedSnapshotHashField(targetCheckpointDataJson);
          const prevApprovedSnap = extractApprovedSnapshotHashField(existing.checkpointDataJson);
          const isExplicitCheckpointReapproval =
            record.status === "APPROVED" &&
            record.contentHash === newHash &&
            (!nextCoreHash ||
              (verifyCheckpointSnapshotHash(
                targetCheckpointDataJson,
                nextApprovedSnap,
                record.classId
              ) &&
                (nextApprovedSnap !== prevApprovedSnap || !cpChanged)));
          if (record.contentHash !== newHash || (cpChanged && !isExplicitCheckpointReapproval)) {
            targetStatus = "DRAFT";
            targetHash = newHash;
          }
        }
      }
    }

    let targetVersionMetaJson = record.versionMetaJson;
    if (targetVersionMetaJson === undefined) {
      const prevMeta = parseFeedbackVersionMeta(existing?.versionMetaJson);
      targetVersionMetaJson = JSON.stringify({
        rowVer: (prevMeta.rowVer || 0) + 1,
        fields: {},
      });
    }

    let targetReconciliationAlert: string | null = existing?.reconciliationAlert ?? null;
    if (record.clearReconciliationAlert === true || targetStatus === "VERIFIED") {
      targetReconciliationAlert = null;
    } else if (
      record.reconciliationAlert !== undefined &&
      record.reconciliationAlert !== null &&
      String(record.reconciliationAlert).trim() !== ""
    ) {
      targetReconciliationAlert = String(record.reconciliationAlert);
    }

    const stmt = db.prepare(`
      INSERT INTO session_feedbacks (
        classId, sessionId, studentId, attendanceStatus,
        quickTagsJson, teacherNote, strengths, improvements, actionPlan,
        finalText, contentHash, status, verifiedAt, errorMessage, reconciliationAlert, versionMetaJson, checkpointDataJson, updatedAt
      )
      VALUES (
        @classId, @sessionId, @studentId, @attendanceStatus,
        @quickTagsJson, @teacherNote, @strengths, @improvements, @actionPlan,
        @finalText, @contentHash, @status, @verifiedAt, @errorMessage, @reconciliationAlert, @versionMetaJson, @checkpointDataJson, datetime('now', 'localtime')
      )
      ON CONFLICT(classId, sessionId, studentId) DO UPDATE SET
        attendanceStatus = excluded.attendanceStatus,
        quickTagsJson = excluded.quickTagsJson,
        teacherNote = excluded.teacherNote,
        strengths = excluded.strengths,
        improvements = excluded.improvements,
        actionPlan = excluded.actionPlan,
        finalText = excluded.finalText,
        contentHash = excluded.contentHash,
        status = excluded.status,
        verifiedAt = excluded.verifiedAt,
        errorMessage = excluded.errorMessage,
        reconciliationAlert = excluded.reconciliationAlert,
        versionMetaJson = excluded.versionMetaJson,
        checkpointDataJson = excluded.checkpointDataJson,
        updatedAt = datetime('now', 'localtime')
    `);
    return stmt.run({
      classId: record.classId,
      sessionId: record.sessionId,
      studentId: record.studentId,
      attendanceStatus: record.attendanceStatus || existing?.attendanceStatus || "UNKNOWN",
      quickTagsJson: record.quickTagsJson ?? "[]",
      teacherNote: record.teacherNote ?? "",
      strengths: record.strengths ?? "",
      improvements: record.improvements ?? "",
      actionPlan: record.actionPlan ?? "",
      finalText: record.finalText ?? "",
      contentHash: targetHash,
      status: targetStatus,
      verifiedAt: record.verifiedAt ?? null,
      errorMessage: record.errorMessage ?? null,
      reconciliationAlert: targetReconciliationAlert,
      versionMetaJson: targetVersionMetaJson,
      checkpointDataJson: targetCheckpointDataJson,
    });
  },

  applyAiProposalAtomic(params: ApplyAiProposalAtomicParams): ApplyAiProposalAtomicResult {
    const db = getDb();
    return runImmediateTransaction(db, () => {
      const existing = db
        .prepare(
          `SELECT * FROM session_feedbacks
           WHERE classId = ? AND sessionId = ? AND studentId = ?`
        )
        .get(params.classId, params.sessionId, params.studentId) as
        | SessionFeedbackRecord
        | undefined;

      if (!existing) {
        return {
          applied: false,
          conflict: true,
          reason: "ROW_NOT_FOUND",
        };
      }

      const meta = parseFeedbackVersionMeta(existing.versionMetaJson);
      const currentStatus = String(existing.status || "").trim().toUpperCase();
      if (currentStatus === "SAVING") {
        return {
          applied: false,
          conflict: true,
          reason: "ROW_SAVING_CONFLICT",
          versionMeta: meta,
          reconciliationAlert: existing.reconciliationAlert ?? null,
        };
      }

      if (
        params.expectedRowVer !== undefined &&
        params.expectedRowVer !== null &&
        meta.rowVer !== params.expectedRowVer
      ) {
        return {
          applied: false,
          conflict: true,
          reason: "ROW_VERSION_CONFLICT",
          versionMeta: meta,
          reconciliationAlert: existing.reconciliationAlert ?? null,
        };
      }

      const targetFields = ["strengths", "improvements", "actionPlan", "finalText"] as const;
      if (params.fieldBaseMap && typeof params.fieldBaseMap === "object") {
        const checkedKeys = new Set<string>([
          ...targetFields,
          ...Object.keys(params.fieldBaseMap),
        ]);
        for (const f of checkedKeys) {
          const baseVer = params.fieldBaseMap[f];
          if (baseVer === undefined || baseVer === null) continue;
          const curVer = meta.fields[f]?.ver || 0;
          if (Number(baseVer) < curVer) {
            return {
              applied: false,
              conflict: true,
              reason: `FIELD_VERSION_CONFLICT:${f}`,
              versionMeta: meta,
              reconciliationAlert: existing.reconciliationAlert ?? null,
            };
          }
        }
      }

      const clientInstanceId = String(params.clientInstanceId || "").trim();
      const clientRev =
        typeof params.clientRev === "number" && Number.isFinite(params.clientRev) && params.clientRev > 0
          ? params.clientRev
          : 0;
      if (clientInstanceId && clientRev > 0) {
        for (const f of targetFields) {
          const cur = meta.fields[f];
          if (cur && cur.cid === clientInstanceId && clientRev < cur.rev) {
            return {
              applied: false,
              conflict: true,
              reason: `STALE_CLIENT_REVISION:${f}`,
              versionMeta: meta,
              reconciliationAlert: existing.reconciliationAlert ?? null,
            };
          }
        }
      }

      if (params.expectedStatus !== undefined && params.expectedStatus !== null) {
        const expStatus = String(params.expectedStatus).trim().toUpperCase();
        if (currentStatus !== expStatus) {
          return {
            applied: false,
            conflict: true,
            reason: "STATUS_CONFLICT",
            versionMeta: meta,
            reconciliationAlert: existing.reconciliationAlert ?? null,
          };
        }
      }

      if (params.expectedReconciliationAlert !== undefined) {
        const curAlert = existing.reconciliationAlert ?? null;
        const expAlert = params.expectedReconciliationAlert ?? null;
        if (curAlert !== expAlert) {
          return {
            applied: false,
            conflict: true,
            reason: "RECONCILIATION_ALERT_CONFLICT",
            versionMeta: meta,
            reconciliationAlert: curAlert,
          };
        }
      }

      if (params.expectedDraftTextHash !== undefined && params.expectedDraftTextHash !== null) {
        const actualDraftHash = computeFeedbackTextContextHash(existing.finalText);
        if (actualDraftHash !== params.expectedDraftTextHash) {
          return {
            applied: false,
            conflict: true,
            reason: "DRAFT_TEXT_HASH_CONFLICT",
            versionMeta: meta,
            reconciliationAlert: existing.reconciliationAlert ?? null,
          };
        }
      }

      if (params.expectedTeacherNoteHash !== undefined && params.expectedTeacherNoteHash !== null) {
        const actualNoteHash = computeFeedbackTextContextHash(existing.teacherNote);
        if (actualNoteHash !== params.expectedTeacherNoteHash) {
          return {
            applied: false,
            conflict: true,
            reason: "TEACHER_NOTE_HASH_CONFLICT",
            versionMeta: meta,
            reconciliationAlert: existing.reconciliationAlert ?? null,
          };
        }
      }

      if (params.expectedQuickTagsHash !== undefined && params.expectedQuickTagsHash !== null) {
        const actualTagsHash = computeFeedbackQuickTagsHash(existing.quickTagsJson ?? "[]");
        if (actualTagsHash !== params.expectedQuickTagsHash) {
          return {
            applied: false,
            conflict: true,
            reason: "QUICK_TAGS_HASH_CONFLICT",
            versionMeta: meta,
            reconciliationAlert: existing.reconciliationAlert ?? null,
          };
        }
      }

      if (
        params.expectedAttendanceStatus !== undefined &&
        params.expectedAttendanceStatus !== null
      ) {
        const curAtt = String(existing.attendanceStatus || "UNKNOWN").trim().toUpperCase();
        const expAtt = String(params.expectedAttendanceStatus).trim().toUpperCase();
        if (curAtt !== expAtt) {
          return {
            applied: false,
            conflict: true,
            reason: "ATTENDANCE_CONFLICT",
            versionMeta: meta,
            reconciliationAlert: existing.reconciliationAlert ?? null,
          };
        }
      }

      if (
        params.expectedCheckpointCoreHash !== undefined &&
        params.expectedCheckpointCoreHash !== null
      ) {
        const actualCpCoreHash = extractCheckpointCoreSnapshotHash(
          existing.checkpointDataJson,
          params.classId
        );
        if (actualCpCoreHash !== params.expectedCheckpointCoreHash) {
          return {
            applied: false,
            conflict: true,
            reason: "CHECKPOINT_CORE_HASH_CONFLICT",
            versionMeta: meta,
            reconciliationAlert: existing.reconciliationAlert ?? null,
          };
        }
      }

      const nextMeta: FeedbackVersionMeta = {
        rowVer: (meta.rowVer || 0) + 1,
        fields: { ...meta.fields },
      };
      for (const f of targetFields) {
        const cur = meta.fields[f] || { ver: 0, cid: "", rev: 0 };
        nextMeta.fields[f] = {
          ver: cur.ver + 1,
          cid: clientInstanceId || cur.cid || "ai_quick_fix",
          rev: clientRev > 0 ? clientRev : cur.rev,
        };
      }
      const nextVersionMetaJson = JSON.stringify(nextMeta);
      const nextStatus = params.status === "WAITING_APPROVAL" ? "WAITING_APPROVAL" : "DRAFT";

      const updateRes = db
        .prepare(
          `UPDATE session_feedbacks
           SET strengths = @strengths,
               improvements = @improvements,
               actionPlan = @actionPlan,
               finalText = @finalText,
               contentHash = '',
               status = @status,
               verifiedAt = NULL,
               versionMetaJson = @versionMetaJson,
               updatedAt = datetime('now', 'localtime')
           WHERE classId = @classId
             AND sessionId = @sessionId
             AND studentId = @studentId
             AND COALESCE(versionMetaJson, '') = @expectedVersionMetaJson`
        )
        .run({
          classId: params.classId,
          sessionId: params.sessionId,
          studentId: params.studentId,
          strengths: params.strengths,
          improvements: params.improvements,
          actionPlan: params.actionPlan,
          finalText: params.finalText,
          status: nextStatus,
          versionMetaJson: nextVersionMetaJson,
          expectedVersionMetaJson: existing.versionMetaJson ?? "",
        });

      if (updateRes.changes === 0) {
        return {
          applied: false,
          conflict: true,
          reason: "ATOMIC_CAS_FAILED",
          versionMeta: meta,
          reconciliationAlert: existing.reconciliationAlert ?? null,
        };
      }

      const updatedRow = db
        .prepare(
          `SELECT * FROM session_feedbacks
           WHERE classId = ? AND sessionId = ? AND studentId = ?`
        )
        .get(params.classId, params.sessionId, params.studentId) as SessionFeedbackRecord;

      return {
        applied: true,
        conflict: false,
        versionMeta: nextMeta,
        reconciliationAlert: updatedRow?.reconciliationAlert ?? null,
        record: updatedRow,
      };
    });
  },

  clearReconciliationAlert(classId: string, sessionId: string, studentId: string) {
    const db = getDb();
    return db
      .prepare(
        `UPDATE session_feedbacks
         SET reconciliationAlert = NULL, updatedAt = datetime('now', 'localtime')
         WHERE classId = ? AND sessionId = ? AND studentId = ?`
      )
      .run(classId, sessionId, studentId);
  },

  approveConditional(params: {
    classId: string;
    sessionId: string;
    studentId: string;
    attendanceStatus: "PRESENT" | "LATE";
    finalText: string;
    contentHash: string;
    checkpointDataJson?: string;
    expectedRowVer?: number | null;
    clientInstanceId?: string;
    clientRev?: number;
    allowServerReconciledCheckpoint?: {
      cpCoreHash: string;
      refreshedHeaderFinalText?: string;
    };
  }): { approved: boolean; conflict?: boolean; reason?: string; versionMeta?: FeedbackVersionMeta } {
    const db = getDb();
    const runTx = () => {
      const existing = db
        .prepare(
          `SELECT status, contentHash, finalText, attendanceStatus, quickTagsJson, teacherNote, strengths, improvements, actionPlan, versionMetaJson, checkpointDataJson
           FROM session_feedbacks
           WHERE classId = ? AND sessionId = ? AND studentId = ?`
        )
        .get(params.classId, params.sessionId, params.studentId) as
        | (SessionFeedbackRecord & { versionMetaJson?: string })
        | undefined;

      const meta = parseFeedbackVersionMeta(existing?.versionMetaJson);
      const hasExpectedRowVer =
        typeof params.expectedRowVer === "number" &&
        Number.isFinite(params.expectedRowVer) &&
        params.expectedRowVer > 0;
      const hasClientRev =
        typeof params.clientRev === "number" && Number.isFinite(params.clientRev) && params.clientRev > 0;
      const hasClientCid = Boolean(params.clientInstanceId && params.clientInstanceId.trim());

      if (existing) {
        if (hasExpectedRowVer && meta.rowVer !== params.expectedRowVer) {
          return { approved: false, conflict: true, reason: "ROW_VERSION_CONFLICT", versionMeta: meta };
        }
        if (hasClientCid || hasClientRev) {
          for (const fEntry of Object.values(meta.fields)) {
            if (!fEntry) continue;
            if (hasClientCid && fEntry.cid === params.clientInstanceId && fEntry.rev > (params.clientRev || 0)) {
              return { approved: false, conflict: true, reason: "NEWER_CLIENT_EDIT", versionMeta: meta };
            }
            if (hasClientCid && fEntry.cid && fEntry.cid !== params.clientInstanceId && fEntry.ver > 0) {
              if (!hasExpectedRowVer || meta.rowVer !== params.expectedRowVer) {
                return { approved: false, conflict: true, reason: "OTHER_CLIENT_EDIT", versionMeta: meta };
              }
            }
          }
        }
        const finalTextEditedByUiClient = Boolean(
          meta.fields?.finalText && meta.fields.finalText.cid && meta.fields.finalText.rev > 0
        );
        const allowedServerFinalText =
          params.allowServerReconciledCheckpoint?.refreshedHeaderFinalText?.trim() || "";
        const incomingFinalTextTrimmed = params.finalText.trim();
        const existingFinalTextTrimmed = (existing.finalText || "").trim();
        const matchesAllowedServerFinalText = Boolean(
          allowedServerFinalText && incomingFinalTextTrimmed === allowedServerFinalText
        );
        if (
          (hasExpectedRowVer || hasClientCid || hasClientRev || finalTextEditedByUiClient) &&
          existingFinalTextTrimmed !== incomingFinalTextTrimmed &&
          !matchesAllowedServerFinalText
        ) {
          return { approved: false, conflict: true, reason: "FINAL_TEXT_DRIFT", versionMeta: meta };
        }
        const existingCore = extractCheckpointCoreFields(
          existing.checkpointDataJson,
          params.classId
        );
        const incomingCore =
          params.checkpointDataJson !== undefined
            ? extractCheckpointCoreFields(params.checkpointDataJson, params.classId)
            : existingCore;
        const existingCpCoreHash = existingCore ? calculateSha256(JSON.stringify(existingCore)) : "";
        const incomingCpCoreHash = incomingCore ? calculateSha256(JSON.stringify(incomingCore)) : "";
        // Allow lazy first-time enrichment of computed 9 [ĐNL] scores when regular LMS sync only stored LT/TH (competencyScores === null)
        const isFirstTimeCompetencyEnrichment = Boolean(
          existingCore &&
            incomingCore &&
            existingCore.competencyScores === null &&
            incomingCore.competencyScores !== null &&
            existingCore.cpStage === incomingCore.cpStage &&
            existingCore.theoryScore === incomingCore.theoryScore &&
            existingCore.practiceScore === incomingCore.practiceScore
        );
        const isVerifiedServerReconciledSync = Boolean(
          params.allowServerReconciledCheckpoint?.cpCoreHash &&
            incomingCpCoreHash &&
            incomingCpCoreHash === params.allowServerReconciledCheckpoint.cpCoreHash
        );
        if (
          params.checkpointDataJson !== undefined &&
          existingCpCoreHash &&
          (hasExpectedRowVer || hasClientCid || hasClientRev) &&
          existingCpCoreHash !== incomingCpCoreHash &&
          !isFirstTimeCompetencyEnrichment &&
          !isVerifiedServerReconciledSync
        ) {
          return {
            approved: false,
            conflict: true,
            reason: "CHECKPOINT_DATA_DRIFT",
            versionMeta: meta,
          };
        }
      }

      const nextMeta: FeedbackVersionMeta = {
        rowVer: (meta.rowVer || 0) + 1,
        fields: { ...meta.fields },
      };
      const nextVersionMetaJson = JSON.stringify(nextMeta);

      const nextCheckpointDataJson =
        params.checkpointDataJson !== undefined
          ? params.checkpointDataJson
          : existing?.checkpointDataJson ?? "{}";

      if (existing) {
        const res = db
          .prepare(`
            UPDATE session_feedbacks
            SET attendanceStatus = @attendanceStatus,
                finalText = @finalText,
                contentHash = @contentHash,
                checkpointDataJson = @checkpointDataJson,
                status = 'APPROVED',
                errorMessage = NULL,
                versionMetaJson = @versionMetaJson,
                updatedAt = datetime('now', 'localtime')
            WHERE classId = @classId
              AND sessionId = @sessionId
              AND studentId = @studentId
              AND COALESCE(versionMetaJson, '') = @expectedVersionMetaJson
              AND COALESCE(finalText, '') = @expectedExistingFinalText
              AND COALESCE(checkpointDataJson, '') = @expectedExistingCheckpointDataJson
          `)
          .run({
            classId: params.classId,
            sessionId: params.sessionId,
            studentId: params.studentId,
            attendanceStatus: params.attendanceStatus,
            finalText: params.finalText,
            contentHash: params.contentHash,
            checkpointDataJson: nextCheckpointDataJson,
            versionMetaJson: nextVersionMetaJson,
            expectedVersionMetaJson: existing.versionMetaJson ?? "",
            expectedExistingFinalText: existing.finalText ?? "",
            expectedExistingCheckpointDataJson: existing.checkpointDataJson ?? "",
          });
        if (res.changes === 0) {
          return { approved: false, conflict: true, reason: "ATOMIC_CAS_FAILED", versionMeta: meta };
        }
      } else {
        db.prepare(`
          INSERT INTO session_feedbacks (
            classId, sessionId, studentId, attendanceStatus,
            quickTagsJson, teacherNote, strengths, improvements, actionPlan,
            finalText, contentHash, status, verifiedAt, errorMessage, versionMetaJson, checkpointDataJson, updatedAt
          )
          VALUES (
            @classId, @sessionId, @studentId, @attendanceStatus,
            '[]', '', '', '', '',
            @finalText, @contentHash, 'APPROVED', NULL, NULL, @versionMetaJson, @checkpointDataJson, datetime('now', 'localtime')
          )
        `).run({
          classId: params.classId,
          sessionId: params.sessionId,
          studentId: params.studentId,
          attendanceStatus: params.attendanceStatus,
          finalText: params.finalText,
          contentHash: params.contentHash,
          versionMetaJson: nextVersionMetaJson,
          checkpointDataJson: nextCheckpointDataJson,
        });
      }

      return { approved: true, versionMeta: nextMeta };
    };

    if (typeof (db as any).transaction === "function") {
      return (db as any).transaction(runTx)();
    }
    return runTx();
  },

  findBySession(classId: string, sessionId: string): SessionFeedbackRecord[] {
    const db = getDb();
    return db
      .prepare(`SELECT * FROM session_feedbacks WHERE classId = ? AND sessionId = ?`)
      .all(classId, sessionId) as SessionFeedbackRecord[];
  },

  findByClass(classId: string): SessionFeedbackRecord[] {
    const db = getDb();
    return db
      .prepare(`SELECT * FROM session_feedbacks WHERE classId = ? ORDER BY id ASC`)
      .all(classId) as SessionFeedbackRecord[];
  },

  findOne(classId: string, sessionId: string, studentId: string): SessionFeedbackRecord | undefined {
    const db = getDb();
    return db
      .prepare(`SELECT * FROM session_feedbacks WHERE classId = ? AND sessionId = ? AND studentId = ?`)
      .get(classId, sessionId, studentId) as SessionFeedbackRecord | undefined;
  },

  updateStatus(
    classId: string,
    sessionId: string,
    studentId: string,
    status: SessionFeedbackRecord["status"],
    verifiedAt?: string | null,
    errorMessage?: string | null,
    expectedContentHash?: string | null
  ) {
    const db = getDb();
    const clearAlertSql = status === "VERIFIED" ? ", reconciliationAlert = NULL" : "";
    if (expectedContentHash !== undefined && expectedContentHash !== null) {
      return db
        .prepare(`
          UPDATE session_feedbacks
          SET status = ?, verifiedAt = ?, errorMessage = ?${clearAlertSql}, updatedAt = datetime('now', 'localtime')
          WHERE classId = ? AND sessionId = ? AND studentId = ? AND contentHash = ?
        `)
        .run(
          status,
          verifiedAt ?? null,
          errorMessage ?? null,
          classId,
          sessionId,
          studentId,
          expectedContentHash
        );
    }
    return db
      .prepare(`
        UPDATE session_feedbacks
        SET status = ?, verifiedAt = ?, errorMessage = ?${clearAlertSql}, updatedAt = datetime('now', 'localtime')
        WHERE classId = ? AND sessionId = ? AND studentId = ?
      `)
      .run(status, verifiedAt ?? null, errorMessage ?? null, classId, sessionId, studentId);
  },

  markVerified(classId: string, sessionId: string, studentId: string, expectedContentHash?: string | null) {
    const db = getDb();
    if (expectedContentHash !== undefined && expectedContentHash !== null) {
      return db
        .prepare(`
          UPDATE session_feedbacks
          SET status = 'VERIFIED', verifiedAt = datetime('now', 'localtime'), errorMessage = NULL, reconciliationAlert = NULL, updatedAt = datetime('now', 'localtime')
          WHERE classId = ? AND sessionId = ? AND studentId = ? AND contentHash = ?
        `)
        .run(classId, sessionId, studentId, expectedContentHash);
    }
    return db
      .prepare(`
        UPDATE session_feedbacks
        SET status = 'VERIFIED', verifiedAt = datetime('now', 'localtime'), errorMessage = NULL, reconciliationAlert = NULL, updatedAt = datetime('now', 'localtime')
        WHERE classId = ? AND sessionId = ? AND studentId = ?
      `)
      .run(classId, sessionId, studentId);
  },

  markCheckpointLmsCompetencyVerified(
    classId: string,
    sessionId: string,
    studentId: string,
    verifiedScores: Record<string, number>,
    verifiedAt?: string | null,
    expectedContentHash?: string | null,
    verifiedTestScores?: {
      slotTheoryScore?: number | null;
      slotPracticeScore?: number | null;
      lmsTheoryQuestionResults?: boolean[] | null;
    } | null
  ): boolean {
    if (!verifiedScores || typeof verifiedScores !== "object" || Array.isArray(verifiedScores)) {
      return false;
    }

    const db = getDb();
    const row = db
      .prepare(
        `SELECT status, contentHash, checkpointDataJson
         FROM session_feedbacks
         WHERE classId = ? AND sessionId = ? AND studentId = ?`
      )
      .get(classId, sessionId, studentId) as
      | { status?: string; contentHash?: string; checkpointDataJson?: string }
      | undefined;

    if (!row || row.status !== "VERIFIED") {
      return false;
    }
    if (
      expectedContentHash !== undefined &&
      expectedContentHash !== null &&
      row.contentHash !== expectedContentHash
    ) {
      return false;
    }

    let parsedCp: Record<string, unknown> = {};
    if (typeof row.checkpointDataJson === "string" && row.checkpointDataJson.trim()) {
      try {
        const parsed = JSON.parse(row.checkpointDataJson);
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
          parsedCp = parsed as Record<string, unknown>;
        }
      } catch {
        parsedCp = {};
      }
    }

    const isLego = Boolean(parsedCp.isLego) || isLegoRoboticsClassCode(classId);
    const requiredKeys = isLego ? LEGO_COMPETENCY_KEYS : SESSION14_COMPETENCY_KEYS;
    const canonicalVerified: Record<string, number> = {};
    const verifiedSourceByKey: Record<string, "LMS_CONFIRMED"> = {};
    for (const k of requiredKeys) {
      const rawVal = (verifiedScores as Record<string, unknown>)[k];
      if (typeof rawVal !== "number" || !Number.isInteger(rawVal) || rawVal < 1 || rawVal > 5) {
        return false;
      }
      canonicalVerified[k] = rawVal;
      verifiedSourceByKey[k] = "LMS_CONFIRMED";
    }

    const extraLmsTestFields: Record<string, unknown> = {};
    if (verifiedTestScores && typeof verifiedTestScores === "object") {
      if (verifiedTestScores.slotTheoryScore !== undefined) {
        const normSlotLt =
          verifiedTestScores.slotTheoryScore === null
            ? null
            : parseStrictCheckpointTestScore(verifiedTestScores.slotTheoryScore);
        extraLmsTestFields.slotTheoryScore = normSlotLt;
        const curLt = parseStrictCheckpointTestScore(parsedCp.theoryScore);
        if (normSlotLt !== null && curLt !== null && Math.abs(normSlotLt - curLt) <= 0.011) {
          extraLmsTestFields.userEditedTheory = false;
        }
      }
      if (verifiedTestScores.slotPracticeScore !== undefined) {
        const normSlotTh =
          verifiedTestScores.slotPracticeScore === null
            ? null
            : parseStrictCheckpointTestScore(verifiedTestScores.slotPracticeScore);
        extraLmsTestFields.slotPracticeScore = normSlotTh;
        const curTh = parseStrictCheckpointTestScore(parsedCp.practiceScore);
        if (normSlotTh !== null && curTh !== null && Math.abs(normSlotTh - curTh) <= 0.011) {
          extraLmsTestFields.userEditedPractice = false;
        }
      }
      if (verifiedTestScores.lmsTheoryQuestionResults !== undefined) {
        const rawQ = verifiedTestScores.lmsTheoryQuestionResults;
        if (rawQ === null) {
          extraLmsTestFields.lmsTheoryQuestionResults = null;
        } else if (
          Array.isArray(rawQ) &&
          rawQ.length > 0 &&
          rawQ.length <= 50 &&
          rawQ.every((x) => typeof x === "boolean")
        ) {
          extraLmsTestFields.lmsTheoryQuestionResults = [...rawQ];
        }
      }
    }

    const nextCpJson = JSON.stringify({
      ...parsedCp,
      ...(isLego ? { isLego: true } : {}),
      ...extraLmsTestFields,
      lmsCompetencyScores: canonicalVerified,
      competencySourceByKey: verifiedSourceByKey,
      competencySource: "LMS_CONFIRMED",
      lmsSyncedAt: verifiedAt || new Date().toISOString(),
    });

    const res = db
      .prepare(
        `UPDATE session_feedbacks
         SET checkpointDataJson = ?, reconciliationAlert = NULL, updatedAt = datetime('now', 'localtime')
         WHERE classId = ? AND sessionId = ? AND studentId = ?
           AND status = 'VERIFIED'
           AND COALESCE(contentHash, '') = ?
           AND COALESCE(checkpointDataJson, '') = ?`
      )
      .run(
        nextCpJson,
        classId,
        sessionId,
        studentId,
        row.contentHash ?? "",
        row.checkpointDataJson ?? ""
      );

    return res.changes > 0;
  },
};

const EPHEMERAL_ATTACHMENT_QUERY_PARAMS = new Set([
  "signature",
  "expires",
  "awsaccesskeyid",
  "googleaccessid",
  "token",
  "sig",
  "key-pair-id",
  "policy",
  "amz-signature",
  "amz-credential",
  "amz-date",
  "amz-expires",
  "amz-signedheaders",
  "amz-security-token",
]);

function normalizeAttachmentRefToken(raw: string): string {
  const trimmed = String(raw || "").trim();
  if (!trimmed) return "";
  if (/^https?:\/\//i.test(trimmed)) {
    try {
      const u = new URL(trimmed);
      const keptParams: Array<[string, string]> = [];
      u.searchParams.forEach((val, key) => {
        const lowerKey = key.toLowerCase();
        if (
          lowerKey.startsWith("x-amz-") ||
          lowerKey.startsWith("x-goog-") ||
          EPHEMERAL_ATTACHMENT_QUERY_PARAMS.has(lowerKey)
        ) {
          return;
        }
        keptParams.push([key, val]);
      });
      keptParams.sort((a, b) =>
        a[0] !== b[0] ? (a[0] < b[0] ? -1 : 1) : a[1] < b[1] ? -1 : a[1] > b[1] ? 1 : 0
      );
      const qs =
        keptParams.length > 0
          ? `?${keptParams.map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`).join("&")}`
          : "";
      return `${u.protocol.toLowerCase()}//${u.host.toLowerCase()}${u.pathname}${qs}`;
    } catch {
      return trimmed;
    }
  }
  return trimmed.replace(/\\/g, "/").replace(/^\/+/, "");
}

export function normalizeLmsSubmittedCount(raw: unknown): number | null {
  if (raw === null || raw === undefined || raw === "" || typeof raw === "boolean") {
    return null;
  }
  const n = Number(raw);
  if (!Number.isFinite(n) || !Number.isInteger(n) || n < 0) {
    return null;
  }
  return n;
}

export function normalizeLmsSubmittedAt(raw: unknown): string | null {
  if (raw === null || raw === undefined || typeof raw === "boolean") {
    return null;
  }
  if (typeof raw === "number") {
    if (!Number.isFinite(raw) || raw <= 0) return null;
    const ms = raw < 1e11 ? raw * 1000 : raw;
    return new Date(ms).toISOString();
  }
  const trimmed = String(raw).trim();
  if (!trimmed) return null;
  if (/^\d{10,13}$/.test(trimmed)) {
    const n = Number(trimmed);
    if (Number.isFinite(n) && n > 0) {
      const ms = trimmed.length <= 10 ? n * 1000 : n;
      return new Date(ms).toISOString();
    }
  }
  const parsedMs = Date.parse(trimmed);
  if (Number.isFinite(parsedMs)) {
    return new Date(parsedMs).toISOString();
  }
  return trimmed;
}

export function normalizeLmsSubmissionStatus(raw: unknown): string | null {
  if (raw === null || raw === undefined || typeof raw === "boolean") {
    return null;
  }
  const upper = String(raw).trim().toUpperCase();
  if (!upper) return null;
  if (upper === "RESUBMITTED" || upper === "RE-SUBMITTED") {
    return "RE_SUBMITTED";
  }
  return upper;
}

export function normalizeLmsAttachmentsFingerprint(raw: unknown): string | null {
  if (raw === null || raw === undefined || typeof raw === "boolean") {
    return null;
  }
  const trimmed = String(raw).trim();
  return trimmed || null;
}

/**
 * Computes a deterministic SHA-256 digest of a submission's attachment descriptors
 * (order-independent, strips volatile presigned query tokens, keeps MindX upload
 * timestamp prefixes so re-uploading a same-named file produces a new digest).
 * Returns `null` when `attachments` is null/undefined (not present in payload).
 */
export function computeLmsAttachmentsFingerprint(attachments: unknown): string | null {
  if (attachments === null || attachments === undefined || !Array.isArray(attachments)) {
    return null;
  }
  const canonicalItems: string[] = [];
  for (const entry of attachments) {
    if (typeof entry === "string") {
      const norm = normalizeAttachmentRefToken(entry);
      if (norm) canonicalItems.push(`str:${norm}`);
      continue;
    }
    if (entry && typeof entry === "object" && !Array.isArray(entry)) {
      const obj = entry as Record<string, unknown>;
      const stable: Record<string, string | number> = {};
      const strKeys = ["id", "_id", "key", "url", "path", "fileName", "filename", "name", "etag", "sha256", "hash"];
      for (const k of strKeys) {
        const val = obj[k];
        if (typeof val === "string" && val.trim()) {
          stable[k] = k === "url" || k === "path" || k === "key" ? normalizeAttachmentRefToken(val) : val.trim();
        }
      }
      if (typeof obj.size === "number" && Number.isFinite(obj.size)) {
        stable.size = obj.size;
      }
      if (Object.keys(stable).length > 0) {
        canonicalItems.push(`obj:${JSON.stringify(stable)}`);
      }
    }
  }
  const uniqueSorted = Array.from(new Set(canonicalItems)).sort((a, b) =>
    a < b ? -1 : a > b ? 1 : 0
  );
  return calculateSha256(JSON.stringify(uniqueSorted));
}

export interface HomeworkSubmissionRecord {
  id?: number;
  classId: string;
  sessionId: string;
  studentId: string;
  submissionId: string;
  originalFileName?: string;
  localFilePath?: string;
  fileHash?: string;
  parseStatus: "PENDING" | "PARSED" | "PARSE_ERROR";
  parseErrorReason?: string | null;
  criteriaGradesJson?: string;
  calculatedScore?: number;
  teacherOverrideScore?: number | null;
  decision: "GRADE" | "REDO";
  feedbackHtml?: string;
  contentHash?: string;
  status:
    | "PENDING"
    | "ANALYZING"
    | "WAITING_APPROVAL"
    | "APPROVED"
    | "SAVING"
    | "PENDING_VERIFICATION"
    | "VERIFIED"
    | "FAILED";
  verifiedAt?: string | null;
  errorMessage?: string | null;
  lmsSubmittedCount?: number | null;
  lmsSubmittedAt?: string | null;
  lmsAttachmentsFingerprint?: string | null;
  lmsSubmissionStatus?: string | null;
  lmsColumnId?: string | null;
  lmsLessonId?: string | null;
  lessonKind?: "CHECKPOINT" | "HOMEWORK" | null;
  draftVersion?: number;
}

export function normalizeHomeworkLessonKind(
  raw: unknown
): "CHECKPOINT" | "HOMEWORK" | null {
  const upper = String(raw ?? "").trim().toUpperCase();
  if (upper === "CHECKPOINT") return "CHECKPOINT";
  if (upper === "HOMEWORK") return "HOMEWORK";
  return null;
}

/**
 * Explicit, idempotent migration adding `lmsColumnId`, `lmsLessonId`, and `lessonKind`
 * to `homework_submissions`. Ignores ONLY `duplicate column name` races and rethrows
 * any real SQLite/I/O error.
 */
export function migrateHomeworkSubmissionLinkageColumns(db: Database.Database): void {
  const cols = db
    .prepare(`PRAGMA table_info(homework_submissions)`)
    .all() as Array<{ name: string }>;
  if (cols.length === 0) return;

  const existingNames = new Set(cols.map((c) => c.name));
  const specs: Array<{ name: string; sql: string }> = [
    {
      name: "lmsColumnId",
      sql: `ALTER TABLE homework_submissions ADD COLUMN lmsColumnId TEXT DEFAULT NULL`,
    },
    {
      name: "lmsLessonId",
      sql: `ALTER TABLE homework_submissions ADD COLUMN lmsLessonId TEXT DEFAULT NULL`,
    },
    {
      name: "lessonKind",
      sql: `ALTER TABLE homework_submissions ADD COLUMN lessonKind TEXT DEFAULT NULL`,
    },
  ];

  for (const spec of specs) {
    if (existingNames.has(spec.name)) continue;
    try {
      db.exec(spec.sql);
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err ?? "");
      if (!/duplicate column name/i.test(msg)) {
        throw err;
      }
    }
  }
}

export function hasVerifiableLmsVersionMeta(
  record:
    | {
        lmsSubmittedCount?: number | null;
        lmsSubmittedAt?: string | null;
        lmsAttachmentsFingerprint?: string | null;
      }
    | null
    | undefined
): boolean {
  if (!record) return false;
  return (
    normalizeLmsSubmittedCount(record.lmsSubmittedCount) !== null ||
    normalizeLmsSubmittedAt(record.lmsSubmittedAt) !== null ||
    normalizeLmsAttachmentsFingerprint(record.lmsAttachmentsFingerprint) !== null
  );
}

/**
 * Canonical deterministic version token for a downloaded/persisted homework submission.
 * Deliberately excludes mutable post-write `lmsSubmissionStatus` (`SUBMITTED -> MARKED`)
 * so grading the exact same submission does not invalidate its version token.
 */
export function computeSubmissionVersionToken(record: {
  fileHash?: string | null;
  lmsSubmittedCount?: number | null;
  lmsSubmittedAt?: string | null;
  lmsAttachmentsFingerprint?: string | null;
}): string {
  const canonical = JSON.stringify({
    fileHash: String(record.fileHash ?? "").trim(),
    lmsSubmittedCount: normalizeLmsSubmittedCount(record.lmsSubmittedCount),
    lmsSubmittedAt: normalizeLmsSubmittedAt(record.lmsSubmittedAt) ?? "",
    lmsAttachmentsFingerprint:
      normalizeLmsAttachmentsFingerprint(record.lmsAttachmentsFingerprint) ?? "",
  });
  return calculateSha256(canonical);
}

/**
 * Returns true ONLY for status transitions that indicate a student resubmission
 * (e.g. SUBMITTED -> RE_SUBMITTED, MARKED/REDO -> SUBMITTED/RE_SUBMITTED).
 * NEVER treats normal post-write grading transitions (SUBMITTED -> MARKED, RE_SUBMITTED -> MARKED)
 * as a resubmission.
 */
export function isResubmissionStatusTransition(prevRaw: unknown, nextRaw: unknown): boolean {
  const prev = normalizeLmsSubmissionStatus(prevRaw);
  const next = normalizeLmsSubmissionStatus(nextRaw);
  if (!prev || !next || prev === next) return false;
  if (prev !== "RE_SUBMITTED" && next === "RE_SUBMITTED") return true;
  if (
    (prev === "REDO" || prev === "MARKED") &&
    (next === "SUBMITTED" || next === "RE_SUBMITTED")
  ) {
    return true;
  }
  return false;
}

/**
 * Validates that a client payload (from Save Draft or Approve) matches the current
 * SQLite submission version (`fileHash`, `lmsSubmittedCount`, `lmsSubmittedAt`,
 * `lmsAttachmentsFingerprint`, and canonical `submissionVersionToken`).
 * Fails closed (`[Stale Conflict]`) if any field mismatches OR if the DB row is versioned
 * and the client omitted version verification fields (stale tab / versionless write).
 */
export function checkClientSubmissionVersionConflict(
  existing: Pick<
    HomeworkSubmissionRecord,
    | "fileHash"
    | "lmsSubmittedCount"
    | "lmsSubmittedAt"
    | "lmsAttachmentsFingerprint"
    | "lmsSubmissionStatus"
  >,
  clientPayload: Record<string, any> | null | undefined
): string | null {
  const dbFileHash = String(existing.fileHash ?? "").trim();
  const dbCount = normalizeLmsSubmittedCount(existing.lmsSubmittedCount);
  const dbAt = normalizeLmsSubmittedAt(existing.lmsSubmittedAt);
  const dbFp = normalizeLmsAttachmentsFingerprint(existing.lmsAttachmentsFingerprint);
  const dbHasLmsVersion = dbCount !== null || dbAt !== null || dbFp !== null;
  const dbToken = computeSubmissionVersionToken(existing);

  const payload =
    clientPayload && typeof clientPayload === "object" ? clientPayload : null;

  const rawToken =
    typeof payload?.submissionVersionToken === "string"
      ? payload.submissionVersionToken.trim()
      : "";
  const hasToken = rawToken.length > 0;

  if (hasToken && rawToken !== dbToken) {
    return "[Stale Conflict] Phiên bản bài nộp (submissionVersionToken) trên cơ sở dữ liệu đã thay đổi sang bản mới hơn so với bản hiển thị trên giao diện. Vui lòng tải lại dữ liệu trước khi lưu hoặc duyệt.";
  }

  const hasFileHashProp =
    Boolean(payload) &&
    Object.prototype.hasOwnProperty.call(payload, "fileHash") &&
    typeof payload!.fileHash === "string" &&
    payload!.fileHash.trim().length > 0;
  if (hasFileHashProp && dbFileHash && payload!.fileHash.trim() !== dbFileHash) {
    return "[Stale Conflict] Phiên bản file bài nộp (fileHash) đã thay đổi so với bản hiển thị trên giao diện.";
  }

  const hasCountProp =
    Boolean(payload) &&
    Object.prototype.hasOwnProperty.call(payload, "lmsSubmittedCount") &&
    payload!.lmsSubmittedCount !== undefined;
  if (hasCountProp) {
    const revCount = normalizeLmsSubmittedCount(payload!.lmsSubmittedCount);
    if (revCount !== dbCount) {
      return "[Stale Conflict] Số lần nộp bài trên LMS (lmsSubmittedCount) đã thay đổi so với bản hiển thị trên giao diện.";
    }
  }

  const hasAtProp =
    Boolean(payload) &&
    Object.prototype.hasOwnProperty.call(payload, "lmsSubmittedAt") &&
    payload!.lmsSubmittedAt !== undefined;
  if (hasAtProp) {
    const revAt = normalizeLmsSubmittedAt(payload!.lmsSubmittedAt);
    if (revAt !== dbAt) {
      return "[Stale Conflict] Thời điểm nộp bài trên LMS (lmsSubmittedAt) đã thay đổi so với bản hiển thị trên giao diện.";
    }
  }

  const hasFpProp =
    Boolean(payload) &&
    Object.prototype.hasOwnProperty.call(payload, "lmsAttachmentsFingerprint") &&
    payload!.lmsAttachmentsFingerprint !== undefined;
  if (hasFpProp) {
    const revFp = normalizeLmsAttachmentsFingerprint(payload!.lmsAttachmentsFingerprint);
    if (revFp !== dbFp) {
      return "[Stale Conflict] Danh sách tệp đính kèm trên LMS (lmsAttachmentsFingerprint) đã thay đổi so với bản hiển thị trên giao diện.";
    }
  }

  if (
    payload &&
    Object.prototype.hasOwnProperty.call(payload, "lmsSubmissionStatus") &&
    payload.lmsSubmissionStatus !== undefined
  ) {
    if (isResubmissionStatusTransition(payload.lmsSubmissionStatus, existing.lmsSubmissionStatus)) {
      return "[Stale Conflict] Bài nộp trên LMS đã chuyển sang bản nộp lại mới hơn so với bản hiển thị trên giao diện.";
    }
  }

  // If the persisted DB row carries LMS version metadata, reject versionless writes (e.g. stale Tab 1
  // omitting token/version fields after Tab 2 downloaded a resubmission)
  if (dbHasLmsVersion && !hasToken) {
    const allDbVersionFieldsExplicitlyMatched =
      (!dbFileHash || hasFileHashProp) &&
      (dbCount === null || hasCountProp) &&
      (dbAt === null || hasAtProp) &&
      (dbFp === null || hasFpProp);
    if (!allDbVersionFieldsExplicitlyMatched) {
      return "[Stale Conflict] Thiếu mã phiên bản bài nộp (submissionVersionToken hoặc thông tin phiên bản LMS) khớp với bản hiện tại trong cơ sở dữ liệu. Vui lòng tải lại dữ liệu trước khi lưu hoặc duyệt.";
    }
  }

  return null;
}

export function computeHomeworkContentHash(record: {
  submissionId: string;
  studentId: string;
  classId: string;
  sessionId: string;
  fileHash?: string | null;
  decision?: "GRADE" | "REDO" | string;
  calculatedScore?: number | null;
  teacherOverrideScore?: number | null;
  criteriaGradesJson?: string | null;
  feedbackHtml?: string | null;
  lmsSubmittedCount?: number | null;
  lmsSubmittedAt?: string | null;
  lmsAttachmentsFingerprint?: string | null;
  lmsSubmissionStatus?: string | null;
}): string {
  const effectiveScore =
    typeof record.teacherOverrideScore === "number" && Number.isFinite(record.teacherOverrideScore)
      ? record.teacherOverrideScore
      : Number(record.calculatedScore ?? 0);
  const normCount = normalizeLmsSubmittedCount(record.lmsSubmittedCount);
  const normAt = normalizeLmsSubmittedAt(record.lmsSubmittedAt);
  const normFp = normalizeLmsAttachmentsFingerprint(record.lmsAttachmentsFingerprint);
  // Deliberately exclude mutable post-write `lmsSubmissionStatus` (`SUBMITTED -> MARKED`)
  // so grading the same submission never invalidates its approved/pending-verification hash.
  const hasLmsVersion =
    normCount !== null || normAt !== null || normFp !== null;

  const canonical = JSON.stringify({
    submissionId: String(record.submissionId || "").trim(),
    studentId: String(record.studentId || "").trim(),
    classId: String(record.classId || "").trim().toUpperCase(),
    sessionId: String(record.sessionId || "").trim(),
    fileHash: String(record.fileHash ?? ""),
    decision: record.decision === "REDO" ? "REDO" : "GRADE",
    effectiveScore,
    criteriaGradesJson: String(record.criteriaGradesJson ?? "[]"),
    feedbackHtml: String(record.feedbackHtml ?? ""),
    ...(hasLmsVersion
      ? {
          lmsSubmittedCount: normCount,
          lmsSubmittedAt: normAt ?? "",
          lmsAttachmentsFingerprint: normFp ?? "",
        }
      : {}),
  });
  return calculateSha256(canonical);
}

export function computeLegacyV3918HomeworkContentHash(record: {
  submissionId: string;
  studentId: string;
  classId: string;
  sessionId: string;
  fileHash?: string | null;
  decision?: "GRADE" | "REDO" | string;
  calculatedScore?: number | null;
  teacherOverrideScore?: number | null;
  criteriaGradesJson?: string | null;
  feedbackHtml?: string | null;
  lmsSubmittedCount?: number | null;
  lmsSubmittedAt?: string | null;
  lmsAttachmentsFingerprint?: string | null;
  lmsSubmissionStatus?: string | null;
}): string {
  const effectiveScore =
    typeof record.teacherOverrideScore === "number" && Number.isFinite(record.teacherOverrideScore)
      ? record.teacherOverrideScore
      : Number(record.calculatedScore ?? 0);
  const normCount = normalizeLmsSubmittedCount(record.lmsSubmittedCount);
  const normAt = normalizeLmsSubmittedAt(record.lmsSubmittedAt);
  const normFp = normalizeLmsAttachmentsFingerprint(record.lmsAttachmentsFingerprint);
  const normLmsStatus = normalizeLmsSubmissionStatus(record.lmsSubmissionStatus);
  const hasLmsVersion =
    normCount !== null || normAt !== null || normFp !== null || normLmsStatus !== null;

  const canonical = JSON.stringify({
    submissionId: String(record.submissionId || "").trim(),
    studentId: String(record.studentId || "").trim(),
    classId: String(record.classId || "").trim().toUpperCase(),
    sessionId: String(record.sessionId || "").trim(),
    fileHash: String(record.fileHash ?? ""),
    decision: record.decision === "REDO" ? "REDO" : "GRADE",
    effectiveScore,
    criteriaGradesJson: String(record.criteriaGradesJson ?? "[]"),
    feedbackHtml: String(record.feedbackHtml ?? ""),
    ...(hasLmsVersion
      ? {
          lmsSubmittedCount: normCount,
          lmsSubmittedAt: normAt ?? "",
          lmsAttachmentsFingerprint: normFp ?? "",
          lmsSubmissionStatus: normLmsStatus ?? "",
        }
      : {}),
  });
  return calculateSha256(canonical);
}

export function matchesHomeworkContentHash(
  record: Parameters<typeof computeHomeworkContentHash>[0],
  hash?: string | null
): boolean {
  if (!hash) return false;
  return (
    hash === computeHomeworkContentHash(record) ||
    hash === computeLegacyV3918HomeworkContentHash(record)
  );
}

export function verifyHomeworkContentIntegrity(record: HomeworkSubmissionRecord): boolean {
  if (!record || !record.contentHash) return false;
  return matchesHomeworkContentHash(record, record.contentHash);
}

function attachGradedFileHash(
  row: HomeworkSubmissionRecord | undefined
): HomeworkSubmissionRecord | undefined {
  if (!row) return row;
  const db = getDb();
  const meta = db
    .prepare(
      `SELECT gradedFileHash, draftSeq, fieldSeqJson, draftVersion FROM homework_submission_meta WHERE submissionId = ?`
    )
    .get(row.submissionId) as
    | { gradedFileHash: string; draftSeq: number; fieldSeqJson: string; draftVersion?: number }
    | undefined;
  const gHash = meta ? meta.gradedFileHash : row.fileHash ?? "";
  const dSeq = meta?.draftSeq ?? 0;
  const fSeqJson = meta?.fieldSeqJson ?? "{}";
  const dVer =
    typeof meta?.draftVersion === "number" &&
    Number.isFinite(meta.draftVersion) &&
    meta.draftVersion >= 1
      ? Math.floor(meta.draftVersion)
      : 1;
  Object.defineProperty(row, "_gradedFileHash", {
    value: gHash,
    enumerable: false,
    configurable: true,
  });
  Object.defineProperty(row, "_draftSeq", {
    value: dSeq,
    enumerable: false,
    configurable: true,
  });
  Object.defineProperty(row, "_fieldSeqJson", {
    value: fSeqJson,
    enumerable: false,
    configurable: true,
  });
  Object.defineProperty(row, "_draftVersion", {
    value: dVer,
    enumerable: false,
    configurable: true,
  });
  row.draftVersion = dVer;
  if (dSeq > 0) {
    (row as any).draftSeq = dSeq;
  }
  return row;
}

export const homeworkSubmissionRepo = {
  upsert(record: HomeworkSubmissionRecord) {
    const db = getDb();

    const runAtomicUpsert = db.transaction(() => {
      // Strict ID integrity check: prevent reassigning submissionId to a different student, class, or session
      const existing = db
        .prepare(
          `SELECT studentId, classId, sessionId, status, contentHash, feedbackHtml, decision, calculatedScore, teacherOverrideScore, criteriaGradesJson, fileHash, parseStatus, lmsSubmittedCount, lmsSubmittedAt, lmsAttachmentsFingerprint, lmsSubmissionStatus, lmsColumnId, lmsLessonId, lessonKind FROM homework_submissions WHERE submissionId = ?`
        )
        .get(record.submissionId) as
        | {
            studentId: string;
            classId: string;
            sessionId: string;
            status: string;
            contentHash: string;
            feedbackHtml: string;
            decision: string;
            calculatedScore: number;
            teacherOverrideScore: number | null;
            criteriaGradesJson: string;
            fileHash: string;
            parseStatus: string;
            lmsSubmittedCount: number | null;
            lmsSubmittedAt: string | null;
            lmsAttachmentsFingerprint: string | null;
            lmsSubmissionStatus: string | null;
            lmsColumnId: string | null;
            lmsLessonId: string | null;
            lessonKind: string | null;
          }
        | undefined;

      if (existing) {
        if (
          existing.studentId !== record.studentId ||
          existing.classId !== record.classId ||
          existing.sessionId !== record.sessionId
        ) {
          throw new Error(
            `[Integrity Violation] Không thể thay đổi liên kết submissionId '${record.submissionId}' (thuộc student='${existing.studentId}', class='${existing.classId}', session='${existing.sessionId}') sang (student='${record.studentId}', class='${record.classId}', session='${record.sessionId}').`
          );
        }
      }

      // Preserve existing LMS version snapshot & column/lesson linkage when callers omit these fields (e.g. AI grading / draft edits)
      const nextLmsSubmittedCount =
        record.lmsSubmittedCount !== undefined
          ? normalizeLmsSubmittedCount(record.lmsSubmittedCount)
          : existing?.lmsSubmittedCount ?? null;
      const nextLmsSubmittedAt =
        record.lmsSubmittedAt !== undefined
          ? normalizeLmsSubmittedAt(record.lmsSubmittedAt)
          : existing?.lmsSubmittedAt ?? null;
      const nextLmsAttachmentsFingerprint =
        record.lmsAttachmentsFingerprint !== undefined
          ? normalizeLmsAttachmentsFingerprint(record.lmsAttachmentsFingerprint)
          : existing?.lmsAttachmentsFingerprint ?? null;
      const nextLmsSubmissionStatus =
        record.lmsSubmissionStatus !== undefined
          ? normalizeLmsSubmissionStatus(record.lmsSubmissionStatus)
          : existing?.lmsSubmissionStatus ?? null;
      const nextLmsColumnId =
        record.lmsColumnId !== undefined
          ? String(record.lmsColumnId ?? "").trim() || null
          : existing?.lmsColumnId ?? null;
      const nextLmsLessonId =
        record.lmsLessonId !== undefined
          ? String(record.lmsLessonId ?? "").trim() || null
          : existing?.lmsLessonId ?? null;
      const nextLessonKind =
        record.lessonKind !== undefined
          ? normalizeHomeworkLessonKind(record.lessonKind)
          : normalizeHomeworkLessonKind(existing?.lessonKind);

      const effectiveRecordForHash = {
        ...record,
        lmsSubmittedCount: nextLmsSubmittedCount,
        lmsSubmittedAt: nextLmsSubmittedAt,
        lmsAttachmentsFingerprint: nextLmsAttachmentsFingerprint,
        lmsSubmissionStatus: nextLmsSubmissionStatus,
      };

      let targetStatus = record.status || "PENDING";
      let targetHash = record.contentHash ?? "";
      let targetVerifiedAt = record.verifiedAt ?? null;
      const compositeHash = computeHomeworkContentHash(effectiveRecordForHash);
      const legacyV3918Hash = computeLegacyV3918HomeworkContentHash(effectiveRecordForHash);
      let anyContentChangedOnExisting = false;

      if (
        existing &&
        (existing.status === "APPROVED" ||
          existing.status === "VERIFIED" ||
          existing.status === "PENDING_VERIFICATION")
      ) {
        const feedbackChanged = (record.feedbackHtml ?? "") !== (existing.feedbackHtml ?? "");
        const scoreChanged = (record.calculatedScore ?? 0) !== (existing.calculatedScore ?? 0);
        const overrideChanged =
          (record.teacherOverrideScore ?? null) !== (existing.teacherOverrideScore ?? null);
        const decisionChanged = (record.decision || "GRADE") !== (existing.decision || "GRADE");
        const criteriaChanged =
          (record.criteriaGradesJson ?? "[]") !== (existing.criteriaGradesJson ?? "[]");
        const fileChanged = (record.fileHash ?? "") !== (existing.fileHash ?? "");
        const parseChanged = (record.parseStatus || "PENDING") !== (existing.parseStatus || "PENDING");
        const lmsCountChanged = nextLmsSubmittedCount !== (existing.lmsSubmittedCount ?? null);
        const lmsAtChanged = (nextLmsSubmittedAt ?? null) !== (existing.lmsSubmittedAt ?? null);
        const lmsFpChanged =
          (nextLmsAttachmentsFingerprint ?? null) !== (existing.lmsAttachmentsFingerprint ?? null);
        // Only treat true resubmission transitions (e.g. RE_SUBMITTED, MARKED/REDO -> SUBMITTED) as change;
        // NEVER treat post-write SUBMITTED -> MARKED on the same submission as content drift!
        const lmsResubmitted = isResubmissionStatusTransition(
          existing.lmsSubmissionStatus,
          nextLmsSubmissionStatus
        );

        const anyContentChanged =
          feedbackChanged ||
          scoreChanged ||
          overrideChanged ||
          decisionChanged ||
          criteriaChanged ||
          fileChanged ||
          parseChanged ||
          lmsCountChanged ||
          lmsAtChanged ||
          lmsFpChanged ||
          lmsResubmitted;
        anyContentChangedOnExisting = anyContentChanged;

        const existingForHash = {
          submissionId: record.submissionId,
          studentId: existing.studentId,
          classId: existing.classId,
          sessionId: existing.sessionId,
          fileHash: existing.fileHash,
          decision: existing.decision,
          calculatedScore: existing.calculatedScore,
          teacherOverrideScore: existing.teacherOverrideScore,
          criteriaGradesJson: existing.criteriaGradesJson,
          feedbackHtml: existing.feedbackHtml,
          lmsSubmittedCount: existing.lmsSubmittedCount,
          lmsSubmittedAt: existing.lmsSubmittedAt,
          lmsAttachmentsFingerprint: existing.lmsAttachmentsFingerprint,
          lmsSubmissionStatus: existing.lmsSubmissionStatus,
        };
        const existingMatchesCurrentOrLegacy = matchesHomeworkContentHash(
          existingForHash,
          existing.contentHash
        );

        if (
          anyContentChanged &&
          (record.contentHash !== compositeHash || record.contentHash === existing.contentHash)
        ) {
          targetStatus = record.status === "PENDING" ? "PENDING" : "WAITING_APPROVAL";
          targetHash = "";
          targetVerifiedAt = null;
        } else if (!anyContentChanged) {
          // If lmsSubmissionStatus transitioned legitimately (e.g. SUBMITTED -> MARKED, not a resubmission)
          // on a legacy v3.9.18 row whose existing.contentHash matched the legacy formula, preserve status
          // and upgrade targetHash to the canonical v3.9.21 hash.
          const isLegitLegacyStatusTransition =
            Boolean(existing.contentHash) &&
            targetHash === existing.contentHash &&
            existing.contentHash === computeLegacyV3918HomeworkContentHash(existingForHash) &&
            !matchesHomeworkContentHash(effectiveRecordForHash, targetHash);
          if (isLegitLegacyStatusTransition) {
            targetHash = compositeHash;
          }
          if (
            existing.status === "PENDING_VERIFICATION" &&
            targetStatus === "APPROVED" &&
            (existingMatchesCurrentOrLegacy ||
              matchesHomeworkContentHash(effectiveRecordForHash, targetHash))
          ) {
            targetStatus = "PENDING_VERIFICATION";
          }
        }
      }

      if (
        targetStatus === "APPROVED" ||
        targetStatus === "VERIFIED" ||
        targetStatus === "PENDING_VERIFICATION"
      ) {
        const isValidHash =
          targetHash === compositeHash ||
          (!anyContentChangedOnExisting && targetHash === legacyV3918Hash);
        if (!isValidHash) {
          targetStatus = "WAITING_APPROVAL";
          targetHash = "";
          targetVerifiedAt = null;
        }
      }

      const existingMeta = db
        .prepare(
          `SELECT gradedFileHash, draftSeq, fieldSeqJson, draftVersion FROM homework_submission_meta WHERE submissionId = ?`
        )
        .get(record.submissionId) as
        | { gradedFileHash: string; draftSeq: number; fieldSeqJson: string; draftVersion?: number }
        | undefined;

      let nextGradedFileHash = existingMeta?.gradedFileHash ?? "";
      if (!existing) {
        nextGradedFileHash = String(record.fileHash ?? "");
      } else if (
        (record as any)._freshlyGraded ||
        (record as any)._freshlyReviewed ||
        targetStatus === "APPROVED" ||
        targetStatus === "VERIFIED" ||
        targetStatus === "PENDING_VERIFICATION"
      ) {
        nextGradedFileHash = String(record.fileHash ?? "");
      } else if (!existingMeta) {
        nextGradedFileHash = String(existing.fileHash ?? "");
      }

      const nextDraftSeq =
        typeof (record as any)._draftSeq === "number"
          ? (record as any)._draftSeq
          : existingMeta?.draftSeq ?? 0;
      const nextFieldSeqJson =
        typeof (record as any)._fieldSeqJson === "string"
          ? (record as any)._fieldSeqJson
          : existingMeta?.fieldSeqJson ?? "{}";
      const prevDraftVersion =
        typeof existingMeta?.draftVersion === "number" &&
        Number.isFinite(existingMeta.draftVersion) &&
        existingMeta.draftVersion >= 1
          ? Math.floor(existingMeta.draftVersion)
          : existing
          ? 1
          : 0;
      const nextDraftVersion = Math.max(1, prevDraftVersion + 1);

      const stmt = db.prepare(`
        INSERT INTO homework_submissions (
          classId, sessionId, studentId, submissionId, originalFileName,
          localFilePath, fileHash, parseStatus, parseErrorReason,
          criteriaGradesJson, calculatedScore, teacherOverrideScore,
          decision, feedbackHtml, contentHash, status, verifiedAt, errorMessage,
          lmsSubmittedCount, lmsSubmittedAt, lmsAttachmentsFingerprint, lmsSubmissionStatus,
          lmsColumnId, lmsLessonId, lessonKind,
          updatedAt
        )
        VALUES (
          @classId, @sessionId, @studentId, @submissionId, @originalFileName,
          @localFilePath, @fileHash, @parseStatus, @parseErrorReason,
          @criteriaGradesJson, @calculatedScore, @teacherOverrideScore,
          @decision, @feedbackHtml, @contentHash, @status, @verifiedAt, @errorMessage,
          @lmsSubmittedCount, @lmsSubmittedAt, @lmsAttachmentsFingerprint, @lmsSubmissionStatus,
          @lmsColumnId, @lmsLessonId, @lessonKind,
          datetime('now', 'localtime')
        )
        ON CONFLICT(submissionId) DO UPDATE SET
          originalFileName = excluded.originalFileName,
          localFilePath = excluded.localFilePath,
          fileHash = excluded.fileHash,
          parseStatus = excluded.parseStatus,
          parseErrorReason = excluded.parseErrorReason,
          criteriaGradesJson = excluded.criteriaGradesJson,
          calculatedScore = excluded.calculatedScore,
          teacherOverrideScore = excluded.teacherOverrideScore,
          decision = excluded.decision,
          feedbackHtml = excluded.feedbackHtml,
          contentHash = excluded.contentHash,
          status = excluded.status,
          verifiedAt = excluded.verifiedAt,
          errorMessage = excluded.errorMessage,
          lmsSubmittedCount = excluded.lmsSubmittedCount,
          lmsSubmittedAt = excluded.lmsSubmittedAt,
          lmsAttachmentsFingerprint = excluded.lmsAttachmentsFingerprint,
          lmsSubmissionStatus = excluded.lmsSubmissionStatus,
          lmsColumnId = excluded.lmsColumnId,
          lmsLessonId = excluded.lmsLessonId,
          lessonKind = excluded.lessonKind,
          updatedAt = datetime('now', 'localtime')
      `);
      const metaStmt = db.prepare(`
        INSERT INTO homework_submission_meta (submissionId, gradedFileHash, draftSeq, fieldSeqJson, draftVersion)
        VALUES (?, ?, ?, ?, ?)
        ON CONFLICT(submissionId) DO UPDATE SET
          gradedFileHash = excluded.gradedFileHash,
          draftSeq = excluded.draftSeq,
          fieldSeqJson = excluded.fieldSeqJson,
          draftVersion = excluded.draftVersion
      `);
      const res = stmt.run({
        classId: record.classId,
        sessionId: record.sessionId,
        studentId: record.studentId,
        submissionId: record.submissionId,
        originalFileName: record.originalFileName ?? "",
        localFilePath: record.localFilePath ?? "",
        fileHash: record.fileHash ?? "",
        parseStatus: record.parseStatus || "PENDING",
        parseErrorReason: record.parseErrorReason ?? null,
        criteriaGradesJson: record.criteriaGradesJson ?? "[]",
        calculatedScore: record.calculatedScore ?? 0,
        teacherOverrideScore: record.teacherOverrideScore ?? null,
        decision: record.decision || "GRADE",
        feedbackHtml: record.feedbackHtml ?? "",
        contentHash: targetHash,
        status: targetStatus,
        verifiedAt: targetVerifiedAt,
        errorMessage: record.errorMessage ?? null,
        lmsSubmittedCount: nextLmsSubmittedCount,
        lmsSubmittedAt: nextLmsSubmittedAt,
        lmsAttachmentsFingerprint: nextLmsAttachmentsFingerprint,
        lmsSubmissionStatus: nextLmsSubmissionStatus,
        lmsColumnId: nextLmsColumnId,
        lmsLessonId: nextLmsLessonId,
        lessonKind: nextLessonKind,
      });
      metaStmt.run(
        record.submissionId,
        nextGradedFileHash,
        nextDraftSeq,
        nextFieldSeqJson,
        nextDraftVersion
      );
      return res;
    });
    return runAtomicUpsert();
  },

  findBySession(classId: string, sessionId: string): HomeworkSubmissionRecord[] {
    const db = getDb();
    const rows = db
      .prepare(`SELECT * FROM homework_submissions WHERE classId = ? AND sessionId = ?`)
      .all(classId, sessionId) as HomeworkSubmissionRecord[];
    return rows.map((r) => attachGradedFileHash(r)!);
  },

  findBySubmissionId(submissionId: string): HomeworkSubmissionRecord | undefined {
    const db = getDb();
    const row = db
      .prepare(`SELECT * FROM homework_submissions WHERE submissionId = ?`)
      .get(submissionId) as HomeworkSubmissionRecord | undefined;
    return attachGradedFileHash(row);
  },

  markVerified(submissionId: string, expectedContentHash?: string) {
    const db = getDb();
    const current = db
      .prepare(`SELECT * FROM homework_submissions WHERE submissionId = ?`)
      .get(submissionId) as HomeworkSubmissionRecord | undefined;

    if (
      !current ||
      (current.status !== "APPROVED" &&
        current.status !== "FAILED" &&
        current.status !== "PENDING_VERIFICATION") ||
      !verifyHomeworkContentIntegrity(current) ||
      (expectedContentHash !== undefined && current.contentHash !== expectedContentHash)
    ) {
      return { changes: 0, lastInsertRowid: 0 };
    }

    return db
      .prepare(`
        UPDATE homework_submissions
        SET status = 'VERIFIED', verifiedAt = datetime('now', 'localtime'), errorMessage = NULL, updatedAt = datetime('now', 'localtime')
        WHERE submissionId = ? AND (status = 'APPROVED' OR status = 'FAILED' OR status = 'PENDING_VERIFICATION') AND contentHash = ?
      `)
      .run(submissionId, current.contentHash);
  },
};

export type SpckSessionSlotNumber = 12 | 13 | 14;
export type SpckSessionNumber = SpckSessionSlotNumber;
export type SpckStageNumber = 1 | 2;
export type SpckStageCode = "GĐ1" | "GĐ2";

export interface SpckStageInfo {
  sessionNumber: SpckSessionSlotNumber;
  stageNumber: SpckStageNumber;
  stageCode: SpckStageCode;
  stageLabel: string;
  fullBadgeLabel: string;
  titleSuffix: string;
}

export function isValidSpckSessionSlot(raw: unknown): raw is SpckSessionSlotNumber {
  const num = typeof raw === "string" && raw.trim() !== "" ? Number(raw.trim()) : raw;
  return typeof num === "number" && Number.isInteger(num) && (num === 12 || num === 13 || num === 14);
}

export function parseSpckSessionSlotStrict(raw: unknown, contextLabel = "SPCK"): SpckSessionSlotNumber {
  if (raw === undefined || raw === null || (typeof raw === "string" && raw.trim() === "")) {
    throw new Error(`[${contextLabel}] Thiếu thông tin buổi nộp SPCK (sessionNumber bắt buộc là 12, 13 hoặc 14).`);
  }
  const num = typeof raw === "string" ? Number(raw.trim()) : raw;
  if (typeof num !== "number" || !Number.isInteger(num) || (num !== 12 && num !== 13 && num !== 14)) {
    throw new Error(
      `[${contextLabel}] Buổi nộp SPCK không hợp lệ (${String(raw)}). Chỉ chấp nhận buổi 12, 13 hoặc 14.`
    );
  }
  return num as SpckSessionSlotNumber;
}

export function getSpckStageInfo(rawSessionNumber: unknown, contextLabel = "SPCK"): SpckStageInfo {
  const sessionNumber = parseSpckSessionSlotStrict(rawSessionNumber, contextLabel);
  if (sessionNumber === 12 || sessionNumber === 13) {
    return {
      sessionNumber,
      stageNumber: 1,
      stageCode: "GĐ1",
      stageLabel: "Giai đoạn 1",
      fullBadgeLabel: `Buổi ${sessionNumber} — Giai đoạn 1`,
      titleSuffix: "",
    };
  }
  return {
    sessionNumber: 14,
    stageNumber: 2,
    stageCode: "GĐ2",
    stageLabel: "Tổng kết cuối khóa",
    fullBadgeLabel: "Buổi 14 — Tổng kết cuối khóa",
    titleSuffix: "",
  };
}

export function assertClassHasSpckSession(
  classId: string,
  rawSessionNumber: unknown,
  contextLabel = "SPCK"
): SpckStageInfo {
  const stageInfo = getSpckStageInfo(rawSessionNumber, contextLabel);
  const normalizedClassId = String(classId || "").trim().toUpperCase();
  if (!normalizedClassId) {
    throw new Error(`[${contextLabel}] Thiếu mã lớp (classId).`);
  }
  const classSessions = classSessionRepo.findByClass(normalizedClassId);
  if (
    classSessions.length > 0 &&
    !classSessions.some((s) => Number(s.sessionNumber) === stageInfo.sessionNumber)
  ) {
    throw new Error(
      `[${contextLabel}] Lớp ${normalizedClassId} chưa có Buổi ${stageInfo.sessionNumber} trong danh sách buổi học đã đồng bộ.`
    );
  }
  return stageInfo;
}

const SPCK_SESSION_SUFFIX_REGEX =
  /\s*(?:(?:—|–|-|\|)\s*Buổi(?:\s+số)?\s*(?:12|13|14)(?:\s*\((?:GĐ\s*[12]|Giai\s+đoạn\s*[12])\))?|\((?:GĐ\s*2|Giai\s+đoạn\s*2)\)|(?:—|–|-|\|)\s*(?:GĐ\s*2|Giai\s+đoạn\s*2))\s*$/i;
const FORBIDDEN_STAGE2_TITLE_REGEX = /\b(?:giai\s*đoạn\s*2|gđ\s*2)\b/i;

export function stripSpckSessionSuffix(rawTitle?: string | null): string {
  let current = String(rawTitle ?? "").replace(/\s+/g, " ").trim();
  while (SPCK_SESSION_SUFFIX_REGEX.test(current)) {
    current = current.replace(SPCK_SESSION_SUFFIX_REGEX, "").trim();
  }
  current = current
    .replace(/\s*(?:—|–|-|\|)?\s*\(?(?:GĐ\s*2|Giai\s+đoạn\s*2)\)?/gi, "")
    .replace(/\s+/g, " ")
    .trim();
  return current;
}

export function formatSpckSessionTitle(
  rawOrBaseTitle: string | null | undefined,
  rawSessionNumber: unknown,
  fallbackStudentName?: string | null
): string {
  const stageInfo = getSpckStageInfo(rawSessionNumber, "formatSpckSessionTitle");
  const stripped = stripSpckSessionSuffix(rawOrBaseTitle);
  const fallbackBase =
    fallbackStudentName && String(fallbackStudentName).trim()
      ? `SPCK ${String(fallbackStudentName).replace(/\s+/g, " ").trim()}`
      : "Sản phẩm cuối khóa";
  const base = stripped || fallbackBase;
  return `${base}${stageInfo.titleSuffix}`;
}

export function isDefaultSpckProductTitle(
  title?: string | null,
  studentFullName?: string | null
): boolean {
  const base = stripSpckSessionSuffix(title);
  if (!base) return true;
  const norm = (s: string) => sharedNormViName(String(s || ""));
  const normBase = norm(base);
  if (
    !normBase ||
    normBase === "spck" ||
    normBase === "san pham cuoi khoa" ||
    normBase === "du an cuoi khoa"
  ) {
    return true;
  }
  if (studentFullName && String(studentFullName).trim()) {
    const normStu = norm(studentFullName);
    if (
      normStu &&
      (normBase === normStu ||
        normBase === `spck ${normStu}` ||
        normBase === `san pham cuoi khoa ${normStu}` ||
        normBase === `du an ${normStu}`)
    ) {
      return true;
    }
  }
  // Also detect generic "SPCK <2-5 capitalized words>" with no separator or topic
  if (/^spck\s+[a-z]+(?:\s+[a-z]+){1,4}$/i.test(normBase) && !/[-:–—|]/.test(base)) {
    return true;
  }
  return false;
}

export function validateSpckTitleLength(
  fullTitle?: string | null,
  expectedSessionNumber?: SpckSessionSlotNumber
): {
  valid: boolean;
  length: number;
  maxLength: 100;
  baseTitle: string;
  hasValidSuffix: boolean;
  isDefaultProductTitle?: boolean;
  reason?: string;
} {
  const trimmed = String(fullTitle ?? "").replace(/\s+/g, " ").trim();
  const length = trimmed.length;
  const baseTitle = stripSpckSessionSuffix(trimmed);

  if (length === 0) {
    return {
      valid: false,
      length: 0,
      maxLength: 100,
      baseTitle: "",
      hasValidSuffix: false,
      reason: "Tiêu đề dự án đang để trống.",
    };
  }
  if (!baseTitle) {
    return {
      valid: false,
      length,
      maxLength: 100,
      baseTitle: "",
      hasValidSuffix: false,
      reason: "Tiêu đề thiếu tên sản phẩm gốc trước hậu tố buổi/giai đoạn.",
    };
  }
  if (FORBIDDEN_STAGE2_TITLE_REGEX.test(trimmed)) {
    return {
      valid: false,
      length,
      maxLength: 100,
      baseTitle,
      hasValidSuffix: false,
      reason: "Tiêu đề dự án không được ghi 'Giai đoạn 2' hoặc 'GĐ2'.",
    };
  }

  let hasValidSuffix = true;
  if (expectedSessionNumber !== undefined && isValidSpckSessionSlot(expectedSessionNumber)) {
    const expectedSuffix = getSpckStageInfo(expectedSessionNumber).titleSuffix.trim();
    if (expectedSuffix) {
      hasValidSuffix = trimmed.endsWith(expectedSuffix);
      if (!hasValidSuffix) {
        return {
          valid: false,
          length,
          maxLength: 100,
          baseTitle,
          hasValidSuffix: false,
          reason: `Tiêu đề phải kết thúc bằng hậu tố giai đoạn "${expectedSuffix}".`,
        };
      }
    } else if (expectedSessionNumber === 14) {
      hasValidSuffix = !SPCK_SESSION_SUFFIX_REGEX.test(trimmed);
      if (!hasValidSuffix) {
        return {
          valid: false,
          length,
          maxLength: 100,
          baseTitle,
          hasValidSuffix: false,
          reason: "Tiêu đề dự án Buổi 14 không được gắn hậu tố Giai đoạn 2.",
        };
      }
    }
  }

  if (length > 100) {
    return {
      valid: false,
      length,
      maxLength: 100,
      baseTitle,
      hasValidSuffix,
      reason: `Tiêu đề đầy đủ vượt quá 100 ký tự (${length}/100). Vui lòng rút gọn tên sản phẩm (không tự động cắt tên).`,
    };
  }

  return {
    valid: true,
    length,
    maxLength: 100,
    baseTitle,
    hasValidSuffix,
  };
}

export interface SpckSessionSubmissionResult {
  sessionNumber: SpckSessionSlotNumber;
  status: "VERIFIED" | "PENDING_VERIFICATION" | "FAILED";
  submittedContentHash: string;
  verifiedAt?: string | null;
  lastVerifiedContentHash?: string | null;
  lastVerifiedAt?: string | null;
  lmsWorkId?: string | null;
  updatedAt: string;
  errorMessage?: string | null;
}

export type SpckSessionResultsMap = Partial<
  Record<"12" | "13" | "14", SpckSessionSubmissionResult>
>;

export interface SpckSessionResultsInspection {
  valid: boolean;
  corruptedReason: string | null;
  entries: SpckSessionResultsMap;
}

export function inspectSpckSessionResultsRaw(raw?: string | null): SpckSessionResultsInspection {
  if (raw === undefined || raw === null) {
    return { valid: true, corruptedReason: null, entries: {} };
  }
  if (typeof raw !== "string") {
    return {
      valid: false,
      corruptedReason: "Dữ liệu lịch sử buổi nộp không phải chuỗi JSON.",
      entries: {},
    };
  }
  const trimmed = raw.trim();
  if (!trimmed || trimmed === "{}") {
    return { valid: true, corruptedReason: null, entries: {} };
  }
  let parsed: any;
  try {
    parsed = JSON.parse(trimmed);
  } catch (err: any) {
    return {
      valid: false,
      corruptedReason: `JSON lịch sử buổi nộp bị lỗi cú pháp: ${err?.message || "Invalid JSON"}`,
      entries: {},
    };
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return {
      valid: false,
      corruptedReason: "Cấu trúc lịch sử buổi nộp không phải đối tượng hợp lệ.",
      entries: {},
    };
  }

  const out: SpckSessionResultsMap = {};
  let corruptedReason: string | null = null;
  const allowedKeys = new Set(["12", "13", "14"]);

  for (const key of Object.keys(parsed)) {
    if (!allowedKeys.has(key)) {
      corruptedReason = `Lịch sử chứa mã buổi không hợp lệ: "${key}".`;
      continue;
    }
    const entry = parsed[key];
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
      corruptedReason = `Bản ghi lịch sử buổi ${key} không phải object hợp lệ.`;
      continue;
    }
    if (
      entry.status !== "VERIFIED" &&
      entry.status !== "PENDING_VERIFICATION" &&
      entry.status !== "FAILED"
    ) {
      corruptedReason = `Trạng thái lịch sử buổi ${key} không hợp lệ: "${String(entry.status)}".`;
      continue;
    }
    const subHash = String(entry.submittedContentHash || "").trim();
    const verHash = String(entry.lastVerifiedContentHash || "").trim();
    const verAt = String(entry.verifiedAt || entry.lastVerifiedAt || "").trim();
    if (entry.status === "VERIFIED" && !subHash && !verHash && !verAt) {
      corruptedReason = `Bản ghi VERIFIED buổi ${key} thiếu cả mã băm và thời gian xác nhận.`;
      continue;
    }
    const slotKey = key as "12" | "13" | "14";
    out[slotKey] = {
      sessionNumber: Number(key) as SpckSessionSlotNumber,
      status: entry.status,
      submittedContentHash: subHash,
      verifiedAt: entry.verifiedAt ?? null,
      lastVerifiedContentHash: entry.lastVerifiedContentHash ?? (entry.status === "VERIFIED" ? subHash : null),
      lastVerifiedAt: entry.lastVerifiedAt ?? (entry.status === "VERIFIED" ? entry.verifiedAt ?? null : null),
      lmsWorkId: entry.lmsWorkId ?? null,
      updatedAt: String(entry.updatedAt || entry.verifiedAt || ""),
      errorMessage: entry.errorMessage ?? null,
    };
  }

  return {
    valid: corruptedReason === null,
    corruptedReason,
    entries: out,
  };
}

export function parseSpckSessionResults(raw?: string | null): SpckSessionResultsMap {
  return inspectSpckSessionResultsRaw(raw).entries;
}

export interface SpckUploadRecord {
  id?: number;
  classId: string;
  studentId: string;
  localFolderPath?: string;
  matchScore?: number;
  isConfirmedByTeacher: number;
  projectTitle?: string;
  baseProjectTitle?: string;
  thumbnailPath?: string;
  screenshotsJson?: string;
  attachmentsJson?: string;
  youtubeUrlsJson?: string;
  relatedLinksJson?: string;
  teacherComment?: string;
  contentHash?: string;
  status:
    | "INSUFFICIENT_INFO"
    | "DRAFT"
    | "WAITING_APPROVAL"
    | "APPROVED"
    | "SAVING"
    | "PENDING_VERIFICATION"
    | "VERIFIED"
    | "FAILED";
  verifiedAt?: string | null;
  errorMessage?: string | null;
  draftSeq?: number;
  sessionResultsJson?: string;
  hasLegacyUnknownSessionHistory?: number;
  legacyHistoryMetaJson?: string;
  historyCorrupted?: number;
  historyCorruptedReason?: string | null;
  approvedSessionNumber?: number | null;
  pendingPortalConfirmation?: number;
  lastPreppedFolderDigest?: string;
  lastDriveUploadedDigest?: string;
  lastWebDeployedDigest?: string;
  lastGxGamesDeployedDigest?: string;
  gxGamesGameId?: string;
  gxGamesStudioId?: string;
  gxGamesLastVersion?: string;
}

export interface SpckSubmissionSnapshot {
  classId: string;
  studentId: string;
  sessionNumber: SpckSessionSlotNumber;
  stageNumber: SpckStageNumber;
  stageCode: SpckStageCode;
  localFolderPath: string;
  projectTitle: string;
  thumbnailPath: string;
  thumbnailByteSha256: string;
  screenshots: Array<{ path: string; byteSha256: string }>;
  attachments: Array<{ path: string; byteSha256: string }>;
  youtubeUrls: string[];
  relatedLinks: Array<{ name: string; url: string }>;
  teacherComment: string;
  teacherNote?: string;
  quickTags?: string[];
  contentHash: string;
  capturedAt: string;
  lmsWorkId?: string | null;
  missingSnapshot?: boolean;
  note?: string;
}

export interface SpckSessionSubmissionRecord {
  id?: number;
  classId: string;
  studentId: string;
  sessionNumber: SpckSessionSlotNumber;
  stageNumber: SpckStageNumber;
  localFolderPath: string;
  isConfirmedByTeacher: number;
  projectTitle: string;
  thumbnailPath: string;
  screenshotsJson: string;
  attachmentsJson: string;
  youtubeUrlsJson: string;
  relatedLinksJson: string;
  teacherComment: string;
  teacherNote: string;
  quickTagsJson: string;
  draftVersion: number;
  isDraftInitialized: number;
  draftStatus:
    | "INSUFFICIENT_INFO"
    | "DRAFT"
    | "WAITING_APPROVAL"
    | "APPROVED"
    | "SAVING"
    | "PENDING_VERIFICATION"
    | "VERIFIED"
    | "FAILED";
  approvedContentHash: string;
  approvedSnapshotJson: string;
  approvedAt: string | null;
  lastAttemptStatus: "VERIFIED" | "PENDING_VERIFICATION" | "FAILED" | null;
  lastAttemptHash: string;
  lastAttemptAt: string | null;
  lastErrorMessage: string | null;
  lastVerifiedHash: string;
  lastVerifiedAt: string | null;
  lastVerifiedLmsWorkId: string | null;
  lastVerifiedSnapshotJson: string;
  missingLegacySnapshot: number;
  driveUploadMetaJson?: string;
  createdAt?: string;
  updatedAt?: string;
}

export function canonicalizeSpckFolderPath(rawPath?: string | null): string {
  const trimmed = String(rawPath ?? "").trim();
  if (!trimmed) return "";
  const safe = assertPathAllowed(trimmed);
  try {
    if (fs.existsSync(safe)) {
      return fs.realpathSync(safe);
    }
  } catch {
    // Fallback to resolved safe path if realpath fails
  }
  return path.resolve(safe);
}

const requestFileDigestCacheStorage =
  typeof AsyncLocalStorage === "function"
    ? new AsyncLocalStorage<Map<string, string>>()
    : null;

export function normalizeSpckFolderKey(rawPath?: string | null): string {
  const trimmed = String(rawPath ?? "").trim();
  if (!trimmed) return "";
  const activeCache = requestFileDigestCacheStorage
    ? requestFileDigestCacheStorage.getStore()
    : undefined;
  const cacheKey = activeCache ? `__normSpckFolderKey__:${trimmed}` : "";
  if (activeCache && activeCache.has(cacheKey)) {
    return activeCache.get(cacheKey)!;
  }
  let result: string;
  try {
    result = canonicalizeSpckFolderPath(trimmed)
      .replace(/\\/g, "/")
      .replace(/\/+$/, "")
      .toLowerCase();
  } catch {
    result = path
      .resolve(trimmed)
      .replace(/\\/g, "/")
      .replace(/\/+$/, "")
      .toLowerCase();
  }
  if (activeCache) {
    activeCache.set(cacheKey, result);
  }
  return result;
}

function parseSpckPathArraySafe(raw?: string | null): string[] {
  if (!raw || typeof raw !== "string") return [];
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed)
      ? parsed.map((item) => String(item ?? "").trim()).filter(Boolean)
      : [];
  } catch {
    return [];
  }
}

function parseSpckRelatedLinksArraySafe(raw?: string | null): Array<{ name: string; url: string }> {
  if (!raw || typeof raw !== "string") return [];
  try {
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed
      .map((item) => {
        if (!item || typeof item !== "object") return null;
        const url = String((item as any).url ?? "").trim();
        const name = String((item as any).name ?? url).trim();
        return url ? { name: name || url, url } : null;
      })
      .filter((x): x is { name: string; url: string } => Boolean(x));
  } catch {
    return [];
  }
}

export function withRequestScopedFileSha256Cache<T>(fn: () => T): T {
  if (!requestFileDigestCacheStorage) {
    return fn();
  }
  const existing = requestFileDigestCacheStorage.getStore();
  if (existing) {
    return fn();
  }
  return requestFileDigestCacheStorage.run(new Map<string, string>(), fn);
}

export function computeSafeFileByteDigest(filePath?: string | null): string {
  const trimmed = String(filePath ?? "").trim();
  if (!trimmed) return "";
  try {
    const safe = assertPathAllowed(trimmed);
    const activeCache = requestFileDigestCacheStorage
      ? requestFileDigestCacheStorage.getStore()
      : undefined;
    if (!fs.existsSync(safe)) {
      return "MISSING";
    }
    const st = fs.statSync(safe);
    if (!st.isFile()) {
      return "MISSING";
    }
    const normSafe = process.platform === "win32" ? safe.toLowerCase() : safe;
    const cacheKey = `${normSafe}|${st.size}|${st.mtimeMs}`;
    if (activeCache?.has(cacheKey)) {
      return activeCache.get(cacheKey)!;
    }
    const digest = calculateSha256(fs.readFileSync(safe));
    activeCache?.set(cacheKey, digest);
    return digest;
  } catch {
    return "DISALLOWED";
  }
}

export function computeSpckContentHash(record: {
  classId: string;
  studentId: string;
  localFolderPath?: string | null;
  isConfirmedByTeacher?: number | boolean | null;
  projectTitle?: string | null;
  thumbnailPath?: string | null;
  screenshotsJson?: string | null;
  attachmentsJson?: string | null;
  youtubeUrlsJson?: string | null;
  relatedLinksJson?: string | null;
  teacherComment?: string | null;
}): string {
  const screenshotPaths = parseSpckPathArraySafe(record.screenshotsJson);
  const attachmentPaths = parseSpckPathArraySafe(record.attachmentsJson);

  const canonical = JSON.stringify({
    classId: String(record.classId || "").trim().toUpperCase(),
    studentId: String(record.studentId || "").trim(),
    localFolderPath: normalizeSpckFolderKey(record.localFolderPath),
    isConfirmedByTeacher: record.isConfirmedByTeacher ? 1 : 0,
    projectTitle: String(record.projectTitle ?? "").trim(),
    thumbnailPath: String(record.thumbnailPath ?? "").trim(),
    thumbnailByteSha256: computeSafeFileByteDigest(record.thumbnailPath),
    screenshotsJson: String(record.screenshotsJson ?? "[]"),
    screenshotByteSha256s: screenshotPaths.map((p) => computeSafeFileByteDigest(p)),
    attachmentsJson: String(record.attachmentsJson ?? "[]"),
    attachmentByteSha256s: attachmentPaths.map((p) => computeSafeFileByteDigest(p)),
    youtubeUrlsJson: String(record.youtubeUrlsJson ?? "[]"),
    relatedLinksJson: String(record.relatedLinksJson ?? "[]"),
    teacherComment: String(record.teacherComment ?? ""),
  });
  return calculateSha256(canonical);
}

export function computeSpckSessionContentHash(
  record: {
    classId: string;
    studentId: string;
    localFolderPath?: string | null;
    isConfirmedByTeacher?: number | boolean | null;
    projectTitle?: string | null;
    thumbnailPath?: string | null;
    screenshotsJson?: string | null;
    attachmentsJson?: string | null;
    youtubeUrlsJson?: string | null;
    relatedLinksJson?: string | null;
    teacherComment?: string | null;
  },
  sessionNumber: SpckSessionSlotNumber
): string {
  const stageInfo = getSpckStageInfo(sessionNumber, "computeSpckSessionContentHash");
  const rawTitle = String(record.projectTitle ?? "").trim();
  const expectedSuffix = stageInfo.titleSuffix.trim();
  const effectiveTitle =
    rawTitle && (!expectedSuffix || rawTitle.endsWith(expectedSuffix))
      ? rawTitle
      : formatSpckSessionTitle(rawTitle, stageInfo.sessionNumber);

  return computeSpckContentHash({
    ...record,
    projectTitle: effectiveTitle,
  });
}

export function verifySpckContentIntegrity(record: SpckUploadRecord | undefined): boolean {
  if (!record || !record.contentHash) return false;
  if (Number(record.isConfirmedByTeacher) !== 1) return false;
  const expected = computeSpckContentHash(record);
  return record.contentHash === expected;
}

export function verifySpckSessionIntegrity(
  sessionRow: SpckSessionSubmissionRecord | undefined,
  expectedSessionNumber?: SpckSessionSlotNumber
): boolean {
  if (!sessionRow || !sessionRow.approvedContentHash) return false;
  if (Number(sessionRow.isConfirmedByTeacher) !== 1) return false;
  if (
    expectedSessionNumber !== undefined &&
    Number(sessionRow.sessionNumber) !== Number(expectedSessionNumber)
  ) {
    return false;
  }
  const expected = computeSpckSessionContentHash(sessionRow, sessionRow.sessionNumber);
  const rawExpected = computeSpckContentHash(sessionRow);
  return (
    sessionRow.approvedContentHash === expected ||
    sessionRow.approvedContentHash === rawExpected
  );
}

export function buildSpckSubmissionSnapshot(
  record: {
    classId: string;
    studentId: string;
    localFolderPath?: string | null;
    projectTitle?: string | null;
    thumbnailPath?: string | null;
    screenshotsJson?: string | null;
    attachmentsJson?: string | null;
    youtubeUrlsJson?: string | null;
    relatedLinksJson?: string | null;
    teacherComment?: string | null;
    teacherNote?: string | null;
    quickTagsJson?: string | null;
  },
  sessionNumber: SpckSessionSlotNumber,
  contentHash: string,
  capturedAt: string,
  lmsWorkId?: string | null
): SpckSubmissionSnapshot {
  const stageInfo = getSpckStageInfo(sessionNumber, "buildSpckSubmissionSnapshot");
  const screenshotPaths = parseSpckPathArraySafe(record.screenshotsJson);
  const attachmentPaths = parseSpckPathArraySafe(record.attachmentsJson);
  const youtubeUrls = parseSpckPathArraySafe(record.youtubeUrlsJson);
  const relatedLinks = parseSpckRelatedLinksArraySafe(record.relatedLinksJson);
  const quickTags = parseSpckPathArraySafe(record.quickTagsJson);
  const thumbPath = String(record.thumbnailPath ?? "").trim();

  return {
    classId: String(record.classId || "").trim().toUpperCase(),
    studentId: String(record.studentId || "").trim(),
    sessionNumber: stageInfo.sessionNumber,
    stageNumber: stageInfo.stageNumber,
    stageCode: stageInfo.stageCode,
    localFolderPath: String(record.localFolderPath ?? "").trim(),
    projectTitle: String(record.projectTitle ?? "").trim(),
    thumbnailPath: thumbPath,
    thumbnailByteSha256: computeSafeFileByteDigest(thumbPath),
    screenshots: screenshotPaths.map((p) => ({
      path: p,
      byteSha256: computeSafeFileByteDigest(p),
    })),
    attachments: attachmentPaths.map((p) => ({
      path: p,
      byteSha256: computeSafeFileByteDigest(p),
    })),
    youtubeUrls,
    relatedLinks,
    teacherComment: String(record.teacherComment ?? ""),
    teacherNote: String(record.teacherNote ?? ""),
    quickTags,
    contentHash,
    capturedAt,
    lmsWorkId: lmsWorkId ?? null,
    missingSnapshot: false,
  };
}

export function parseSpckSubmissionSnapshot(rawJson?: string | null): SpckSubmissionSnapshot | null {
  if (!rawJson || typeof rawJson !== "string") return null;
  const trimmed = rawJson.trim();
  if (!trimmed || trimmed === "{}") return null;
  try {
    const parsed = JSON.parse(trimmed);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    return parsed as SpckSubmissionSnapshot;
  } catch {
    return null;
  }
}

export function checkSpckSnapshotFileDrift(snapshot: SpckSubmissionSnapshot | null): {
  hasFileDrift: boolean;
  driftedFiles: string[];
} {
  if (!snapshot || snapshot.missingSnapshot) {
    return { hasFileDrift: false, driftedFiles: [] };
  }
  const driftedFiles: string[] = [];

  const isEphemeralBotArtifactMissing = (filePath: string, currentDigest: string) =>
    currentDigest === "MISSING" &&
    (/[\\/]_spck_app_shots[\\/]/i.test(filePath) ||
      /_(?:web|app|robotics)_package\.zip$/i.test(filePath) ||
      /_gamemaker\.yyz$/i.test(filePath) ||
      /[\\/]spck_lms_trim_[^\\/]+\.zip$/i.test(filePath));

  if (snapshot.thumbnailPath && snapshot.thumbnailByteSha256) {
    const currentDigest = computeSafeFileByteDigest(snapshot.thumbnailPath);
    if (
      currentDigest !== snapshot.thumbnailByteSha256 &&
      !isEphemeralBotArtifactMissing(snapshot.thumbnailPath, currentDigest)
    ) {
      driftedFiles.push(path.basename(snapshot.thumbnailPath) || snapshot.thumbnailPath);
    }
  }

  for (const item of Array.isArray(snapshot.screenshots) ? snapshot.screenshots : []) {
    if (item?.path && item?.byteSha256) {
      const currentDigest = computeSafeFileByteDigest(item.path);
      if (
        currentDigest !== item.byteSha256 &&
        !isEphemeralBotArtifactMissing(item.path, currentDigest)
      ) {
        driftedFiles.push(path.basename(item.path) || item.path);
      }
    }
  }

  for (const item of Array.isArray(snapshot.attachments) ? snapshot.attachments : []) {
    if (item?.path && item?.byteSha256) {
      const currentDigest = computeSafeFileByteDigest(item.path);
      if (
        currentDigest !== item.byteSha256 &&
        !isEphemeralBotArtifactMissing(item.path, currentDigest)
      ) {
        driftedFiles.push(path.basename(item.path) || item.path);
      }
    }
  }

  return {
    hasFileDrift: driftedFiles.length > 0,
    driftedFiles: Array.from(new Set(driftedFiles)),
  };
}

export function migrateSpckSessionSubmissions(customDb?: Database.Database): {
  migratedSessionRows: number;
  legacyUnknownRows: number;
  corruptedRows: number;
} {
  const db = customDb || getDb();
  let migratedSessionRows = 0;
  let legacyUnknownRows = 0;
  let corruptedRows = 0;

  const rows = db.prepare(`SELECT * FROM spck_uploads`).all() as Array<
    SpckUploadRecord & { createdAt?: string; updatedAt?: string }
  >;

  for (const row of rows) {
    const baseTitle = stripSpckSessionSuffix(row.baseProjectTitle || row.projectTitle || "");
    if (baseTitle && (!row.baseProjectTitle || !row.baseProjectTitle.trim())) {
      db.prepare(`UPDATE spck_uploads SET baseProjectTitle = ? WHERE classId = ? AND studentId = ?`).run(
        baseTitle,
        row.classId,
        row.studentId
      );
    }

    const inspection = inspectSpckSessionResultsRaw(row.sessionResultsJson);

    if (!inspection.valid) {
      corruptedRows++;
      db.prepare(
        `UPDATE spck_uploads
         SET historyCorrupted = 1,
             historyCorruptedReason = ?
         WHERE classId = ? AND studentId = ?`
      ).run(inspection.corruptedReason, row.classId, row.studentId);
    }

    const entryKeys = Object.keys(inspection.entries) as Array<"12" | "13" | "14">;
    if (entryKeys.length > 0) {
      for (const key of entryKeys) {
        const entry = inspection.entries[key]!;
        const sessionNum = Number(key) as SpckSessionSlotNumber;
        const stageInfo = getSpckStageInfo(sessionNum);
        const existingSession = db
          .prepare(
            `SELECT * FROM spck_session_submissions WHERE classId = ? AND studentId = ? AND sessionNumber = ?`
          )
          .get(row.classId, row.studentId, sessionNum) as SpckSessionSubmissionRecord | undefined;

        const verHash =
          entry.status === "VERIFIED"
            ? entry.submittedContentHash || entry.lastVerifiedContentHash || row.contentHash || ""
            : entry.lastVerifiedContentHash || "";
        const verAt =
          entry.status === "VERIFIED"
            ? entry.verifiedAt || entry.lastVerifiedAt || row.verifiedAt || entry.updatedAt || null
            : entry.lastVerifiedAt || entry.verifiedAt || null;

        if (!existingSession) {
          const hasVer = Boolean(verHash || verAt);
          const legacySnap = hasVer
            ? JSON.stringify({
                classId: row.classId,
                studentId: row.studentId,
                sessionNumber: sessionNum,
                stageNumber: stageInfo.stageNumber,
                stageCode: stageInfo.stageCode,
                contentHash: verHash,
                capturedAt: verAt || entry.updatedAt || "",
                missingSnapshot: true,
                note: "Thiếu bản lưu nội dung cũ (dữ liệu chuyển đổi chỉ có mã kiểm tra và thời gian xác nhận).",
              })
            : "{}";

          const formattedTitle = formatSpckSessionTitle(
            baseTitle || row.projectTitle,
            sessionNum
          );

          db.prepare(
            `INSERT INTO spck_session_submissions (
              classId, studentId, sessionNumber, stageNumber, localFolderPath,
              isConfirmedByTeacher, projectTitle, thumbnailPath, screenshotsJson,
              attachmentsJson, youtubeUrlsJson, relatedLinksJson, teacherComment,
              teacherNote, quickTagsJson, draftVersion, isDraftInitialized,
              draftStatus, approvedContentHash, approvedSnapshotJson, approvedAt,
              lastAttemptStatus, lastAttemptHash, lastAttemptAt, lastErrorMessage,
              lastVerifiedHash, lastVerifiedAt, lastVerifiedLmsWorkId,
              lastVerifiedSnapshotJson, missingLegacySnapshot, updatedAt
            ) VALUES (
              ?, ?, ?, ?, ?,
              ?, ?, ?, ?,
              ?, ?, ?, ?,
              '', '[]', 1, 1,
              ?, '', '{}', NULL,
              ?, ?, ?, ?,
              ?, ?, ?,
              ?, ?, ?
            )`
          ).run(
            row.classId,
            row.studentId,
            sessionNum,
            stageInfo.stageNumber,
            row.localFolderPath || "",
            row.isConfirmedByTeacher ?? 0,
            formattedTitle,
            row.thumbnailPath || "",
            row.screenshotsJson || "[]",
            row.attachmentsJson || "[]",
            row.youtubeUrlsJson || "[]",
            row.relatedLinksJson || "[]",
            row.teacherComment || "",
            entry.status === "VERIFIED" ? "VERIFIED" : "FAILED",
            entry.status,
            entry.submittedContentHash || "",
            entry.updatedAt || verAt || null,
            entry.errorMessage ?? null,
            verHash,
            verAt,
            entry.lmsWorkId ?? null,
            legacySnap,
            hasVer ? 1 : 0,
            entry.updatedAt || verAt || new Date().toISOString()
          );
          migratedSessionRows++;
        } else if (!existingSession.lastAttemptStatus && entry.status) {
          const hasVer = Boolean(verHash || verAt);
          const legacySnap =
            hasVer && (!existingSession.lastVerifiedSnapshotJson || existingSession.lastVerifiedSnapshotJson === "{}")
              ? JSON.stringify({
                  classId: row.classId,
                  studentId: row.studentId,
                  sessionNumber: sessionNum,
                  stageNumber: stageInfo.stageNumber,
                  stageCode: stageInfo.stageCode,
                  contentHash: verHash,
                  capturedAt: verAt || entry.updatedAt || "",
                  missingSnapshot: true,
                  note: "Thiếu bản lưu nội dung cũ (dữ liệu chuyển đổi chỉ có mã kiểm tra và thời gian xác nhận).",
                })
              : existingSession.lastVerifiedSnapshotJson || "{}";

          db.prepare(
            `UPDATE spck_session_submissions
             SET lastAttemptStatus = ?,
                 lastAttemptHash = ?,
                 lastAttemptAt = ?,
                 lastErrorMessage = ?,
                 lastVerifiedHash = COALESCE(NULLIF(lastVerifiedHash, ''), ?),
                 lastVerifiedAt = COALESCE(lastVerifiedAt, ?),
                 lastVerifiedSnapshotJson = ?,
                 missingLegacySnapshot = CASE WHEN missingLegacySnapshot = 1 OR ? = 1 THEN 1 ELSE 0 END
             WHERE classId = ? AND studentId = ? AND sessionNumber = ?`
          ).run(
            entry.status,
            entry.submittedContentHash || "",
            entry.updatedAt || verAt || null,
            entry.errorMessage ?? null,
            verHash,
            verAt,
            legacySnap,
            hasVer && (!existingSession.lastVerifiedSnapshotJson || existingSession.lastVerifiedSnapshotJson === "{}") ? 1 : 0,
            row.classId,
            row.studentId,
            sessionNum
          );
          migratedSessionRows++;
        }
      }
    } else if (
      inspection.valid &&
      (row.status === "VERIFIED" || (row.verifiedAt && String(row.verifiedAt).trim() !== ""))
    ) {
      // Legacy record verified without session breakdown -> mark hasLegacyUnknownSessionHistory = 1 permanently
      const sessionRowsCount = (
        db
          .prepare(
            `SELECT COUNT(*) AS cnt FROM spck_session_submissions WHERE classId = ? AND studentId = ? AND lastAttemptStatus IS NOT NULL`
          )
          .get(row.classId, row.studentId) as { cnt: number }
      ).cnt;

      if (sessionRowsCount === 0) {
        const legacyMeta = JSON.stringify({
          legacyVerifiedAt: row.verifiedAt || row.updatedAt || null,
          legacyContentHash: row.contentHash || "",
          missingSnapshot: true,
          note: "Thiếu bản lưu nội dung cũ (bản ghi từ phiên bản trước không ghi nhận cụ thể buổi 12, 13 hay 14).",
        });
        db.prepare(
          `UPDATE spck_uploads
           SET hasLegacyUnknownSessionHistory = 1,
               legacyHistoryMetaJson = CASE WHEN legacyHistoryMetaJson IS NULL OR legacyHistoryMetaJson = '' OR legacyHistoryMetaJson = '{}' THEN ? ELSE legacyHistoryMetaJson END
           WHERE classId = ? AND studentId = ?`
        ).run(legacyMeta, row.classId, row.studentId);
        legacyUnknownRows++;
      }
    }
  }

  return { migratedSessionRows, legacyUnknownRows, corruptedRows };
}

function mergeSessionResultsPreservingHistory(
  existingRaw: string | null | undefined,
  incomingRaw: string | null | undefined,
  classId: string,
  studentId: string,
  db: Database.Database
): {
  mergedJson: string;
  historyCorrupted: number;
  historyCorruptedReason: string | null;
} {
  const existingInsp = inspectSpckSessionResultsRaw(existingRaw);
  const incomingInsp =
    incomingRaw !== undefined && incomingRaw !== null
      ? inspectSpckSessionResultsRaw(incomingRaw)
      : { valid: true, corruptedReason: null, entries: {} as SpckSessionResultsMap };

  if (!existingInsp.valid) {
    return {
      mergedJson: String(existingRaw || "{}"),
      historyCorrupted: 1,
      historyCorruptedReason: existingInsp.corruptedReason,
    };
  }
  if (!incomingInsp.valid) {
    return {
      mergedJson: String(incomingRaw || "{}"),
      historyCorrupted: 1,
      historyCorruptedReason: incomingInsp.corruptedReason,
    };
  }

  // Merge: start from existing entries, overlay incoming entries (never deleting existing keys if incoming is "{}" from a stale read!),
  // and overlay any authoritative rows from spck_session_submissions.
  const merged: SpckSessionResultsMap = { ...existingInsp.entries };
  for (const key of ["12", "13", "14"] as const) {
    const inc = incomingInsp.entries[key];
    if (inc) {
      const prev = merged[key];
      if (!prev) {
        merged[key] = inc;
      } else {
        // Preserve lastVerified* if prev was VERIFIED
        merged[key] = {
          ...inc,
          lastVerifiedContentHash:
            inc.lastVerifiedContentHash ||
            (prev.status === "VERIFIED" ? prev.submittedContentHash : prev.lastVerifiedContentHash) ||
            null,
          lastVerifiedAt:
            inc.lastVerifiedAt ||
            (prev.status === "VERIFIED" ? prev.verifiedAt : prev.lastVerifiedAt) ||
            null,
        };
      }
    }
  }

  try {
    const sessionRows = db
      .prepare(
        `SELECT sessionNumber, lastAttemptStatus, lastAttemptHash, lastAttemptAt, lastErrorMessage, lastVerifiedHash, lastVerifiedAt, lastVerifiedLmsWorkId
         FROM spck_session_submissions
         WHERE classId = ? AND studentId = ? AND lastAttemptStatus IS NOT NULL`
      )
      .all(classId, studentId) as Array<{
      sessionNumber: number;
      lastAttemptStatus: "VERIFIED" | "PENDING_VERIFICATION" | "FAILED" | null;
      lastAttemptHash: string;
      lastAttemptAt: string | null;
      lastErrorMessage: string | null;
      lastVerifiedHash: string;
      lastVerifiedAt: string | null;
      lastVerifiedLmsWorkId: string | null;
    }>;

    for (const sr of sessionRows) {
      if ((sr.sessionNumber === 12 || sr.sessionNumber === 13 || sr.sessionNumber === 14) && sr.lastAttemptStatus) {
        const key = String(sr.sessionNumber) as "12" | "13" | "14";
        merged[key] = {
          sessionNumber: sr.sessionNumber as SpckSessionSlotNumber,
          status: sr.lastAttemptStatus,
          submittedContentHash: sr.lastAttemptHash || sr.lastVerifiedHash || "",
          verifiedAt: sr.lastAttemptStatus === "VERIFIED" ? sr.lastVerifiedAt : sr.lastVerifiedAt ?? null,
          lastVerifiedContentHash: sr.lastVerifiedHash || null,
          lastVerifiedAt: sr.lastVerifiedAt || null,
          lmsWorkId: sr.lastVerifiedLmsWorkId || null,
          updatedAt: sr.lastAttemptAt || sr.lastVerifiedAt || "",
          errorMessage:
            sr.lastAttemptStatus === "FAILED" || sr.lastAttemptStatus === "PENDING_VERIFICATION"
              ? sr.lastErrorMessage
              : null,
        };
      }
    }
  } catch {}

  return {
    mergedJson: JSON.stringify(merged),
    historyCorrupted: 0,
    historyCorruptedReason: null,
  };
}

export const spckUploadRepo = {
  upsert(record: SpckUploadRecord) {
    const db = getDb();
    const existing = db
      .prepare(
        `SELECT localFolderPath, isConfirmedByTeacher, projectTitle, baseProjectTitle, thumbnailPath, screenshotsJson, attachmentsJson, youtubeUrlsJson, relatedLinksJson, teacherComment, contentHash, status, verifiedAt, draftSeq, sessionResultsJson, hasLegacyUnknownSessionHistory, legacyHistoryMetaJson, historyCorrupted, historyCorruptedReason, approvedSessionNumber, pendingPortalConfirmation, lastPreppedFolderDigest, lastDriveUploadedDigest, lastWebDeployedDigest, lastGxGamesDeployedDigest, gxGamesGameId, gxGamesStudioId, gxGamesLastVersion FROM spck_uploads WHERE classId = ? AND studentId = ?`
      )
      .get(record.classId, record.studentId) as
      | {
          localFolderPath: string;
          isConfirmedByTeacher: number;
          projectTitle: string;
          baseProjectTitle?: string;
          thumbnailPath: string;
          screenshotsJson: string;
          attachmentsJson: string;
          youtubeUrlsJson: string;
          relatedLinksJson: string;
          teacherComment: string;
          contentHash: string;
          status: string;
          verifiedAt: string | null;
          draftSeq?: number;
          sessionResultsJson?: string;
          hasLegacyUnknownSessionHistory?: number;
          legacyHistoryMetaJson?: string;
          historyCorrupted?: number;
          historyCorruptedReason?: string | null;
          approvedSessionNumber?: number | null;
          pendingPortalConfirmation?: number;
          lastPreppedFolderDigest?: string;
          lastDriveUploadedDigest?: string;
          lastWebDeployedDigest?: string;
          lastGxGamesDeployedDigest?: string;
          gxGamesGameId?: string;
          gxGamesStudioId?: string;
          gxGamesLastVersion?: string;
        }
      | undefined;

    let targetStatus = record.status || "DRAFT";
    let targetHash = record.contentHash ?? "";
    let targetVerifiedAt = record.verifiedAt ?? null;
    let targetApprovedSessionNumber =
      record.approvedSessionNumber !== undefined
        ? record.approvedSessionNumber
        : existing?.approvedSessionNumber ?? null;

    if (existing && (existing.status === "APPROVED" || existing.status === "VERIFIED")) {
      const folderChanged =
        normalizeSpckFolderKey(record.localFolderPath) !==
        normalizeSpckFolderKey(existing.localFolderPath);
      const confirmedChanged =
        (record.isConfirmedByTeacher ?? 0) !== (existing.isConfirmedByTeacher ?? 0);
      const titleChanged = (record.projectTitle ?? "") !== (existing.projectTitle ?? "");
      const thumbChanged = (record.thumbnailPath ?? "") !== (existing.thumbnailPath ?? "");
      const screenshotsChanged =
        (record.screenshotsJson ?? "[]") !== (existing.screenshotsJson ?? "[]");
      const attachmentsChanged =
        (record.attachmentsJson ?? "[]") !== (existing.attachmentsJson ?? "[]");
      const youtubeChanged =
        (record.youtubeUrlsJson ?? "[]") !== (existing.youtubeUrlsJson ?? "[]");
      const linksChanged =
        (record.relatedLinksJson ?? "[]") !== (existing.relatedLinksJson ?? "[]");
      const commentChanged = (record.teacherComment ?? "") !== (existing.teacherComment ?? "");

      const anyChanged =
        folderChanged ||
        confirmedChanged ||
        titleChanged ||
        thumbChanged ||
        screenshotsChanged ||
        attachmentsChanged ||
        youtubeChanged ||
        linksChanged ||
        commentChanged;

      const compositeHash = computeSpckContentHash(record);
      if (anyChanged && (record.contentHash !== compositeHash || record.contentHash === existing.contentHash)) {
        targetStatus = "WAITING_APPROVAL";
        targetHash = "";
        targetVerifiedAt = null;
        targetApprovedSessionNumber = null;
      }
    }

    if (targetStatus === "APPROVED" || targetStatus === "VERIFIED") {
      const compositeHash = computeSpckContentHash(record);
      if (Number(record.isConfirmedByTeacher) !== 1 || targetHash !== compositeHash) {
        targetStatus = "WAITING_APPROVAL";
        targetHash = "";
        targetVerifiedAt = null;
        targetApprovedSessionNumber = null;
      }
    }

    const nextDraftSeq =
      typeof record.draftSeq === "number" && Number.isFinite(record.draftSeq)
        ? Math.max(record.draftSeq, existing?.draftSeq ?? 0)
        : existing?.draftSeq ?? 0;

    // Merge sessionResultsJson so a slow background job holding stale `existing.sessionResultsJson = "{}"`
    // NEVER erases newly verified/failed session results!
    const mergedHistory = mergeSessionResultsPreservingHistory(
      existing?.sessionResultsJson,
      record.sessionResultsJson,
      record.classId,
      record.studentId,
      db
    );
    const nextSessionResultsJson = mergedHistory.mergedJson;

    const nextHistoryCorrupted =
      record.historyCorrupted !== undefined
        ? record.historyCorrupted
        : existing?.historyCorrupted || mergedHistory.historyCorrupted || 0;
    const nextHistoryCorruptedReason =
      record.historyCorruptedReason !== undefined
        ? record.historyCorruptedReason
        : existing?.historyCorruptedReason || mergedHistory.historyCorruptedReason || null;

    // Detect legacy unknown-session VERIFIED record and preserve flag across edits & Session 14 submissions (T08)
    let nextHasLegacyUnknown =
      record.hasLegacyUnknownSessionHistory !== undefined
        ? record.hasLegacyUnknownSessionHistory
        : existing?.hasLegacyUnknownSessionHistory ?? 0;
    let nextLegacyMetaJson =
      record.legacyHistoryMetaJson && record.legacyHistoryMetaJson !== "{}"
        ? record.legacyHistoryMetaJson
        : existing?.legacyHistoryMetaJson ?? "{}";

    if (
      !nextHasLegacyUnknown &&
      nextHistoryCorrupted === 0 &&
      (targetStatus === "VERIFIED" || (targetVerifiedAt && String(targetVerifiedAt).trim() !== "")) &&
      Object.keys(parseSpckSessionResults(nextSessionResultsJson)).length === 0
    ) {
      nextHasLegacyUnknown = 1;
      if (!nextLegacyMetaJson || nextLegacyMetaJson === "{}") {
        nextLegacyMetaJson = JSON.stringify({
          legacyVerifiedAt: targetVerifiedAt || new Date().toISOString(),
          legacyContentHash: targetHash || "",
          missingSnapshot: true,
          note: "Thiếu bản lưu nội dung cũ (bản ghi từ phiên bản trước không ghi nhận cụ thể buổi 12, 13 hay 14).",
        });
      }
    }

    const computedBaseTitle =
      stripSpckSessionSuffix(record.baseProjectTitle || record.projectTitle || "") ||
      stripSpckSessionSuffix(existing?.baseProjectTitle || existing?.projectTitle || "");

    const nextPendingPortalConfirmation =
      record.pendingPortalConfirmation !== undefined
        ? record.pendingPortalConfirmation
          ? 1
          : 0
        : existing?.pendingPortalConfirmation ?? 0;

    const folderKeyUnchanged =
      !existing?.localFolderPath ||
      normalizeSpckFolderKey(record.localFolderPath) ===
        normalizeSpckFolderKey(existing.localFolderPath);
    const nextLastPreppedFolderDigest =
      record.lastPreppedFolderDigest !== undefined
        ? String(record.lastPreppedFolderDigest || "")
        : folderKeyUnchanged
        ? existing?.lastPreppedFolderDigest ?? ""
        : "";
    const nextLastDriveUploadedDigest =
      record.lastDriveUploadedDigest !== undefined
        ? String(record.lastDriveUploadedDigest || "")
        : folderKeyUnchanged
        ? existing?.lastDriveUploadedDigest ?? ""
        : "";
    const nextLastWebDeployedDigest =
      record.lastWebDeployedDigest !== undefined
        ? String(record.lastWebDeployedDigest || "")
        : folderKeyUnchanged
        ? existing?.lastWebDeployedDigest ?? ""
        : "";
    const nextLastGxGamesDeployedDigest =
      record.lastGxGamesDeployedDigest !== undefined
        ? String(record.lastGxGamesDeployedDigest || "")
        : folderKeyUnchanged
        ? existing?.lastGxGamesDeployedDigest ?? ""
        : "";
    const nextGxGamesGameId =
      record.gxGamesGameId !== undefined
        ? String(record.gxGamesGameId || "")
        : existing?.gxGamesGameId ?? "";
    const nextGxGamesStudioId =
      record.gxGamesStudioId !== undefined
        ? String(record.gxGamesStudioId || "")
        : existing?.gxGamesStudioId ?? "";
    const nextGxGamesLastVersion =
      record.gxGamesLastVersion !== undefined
        ? String(record.gxGamesLastVersion || "")
        : existing?.gxGamesLastVersion ?? "";

    const stmt = db.prepare(`
      INSERT INTO spck_uploads (
        classId, studentId, localFolderPath, matchScore, isConfirmedByTeacher,
        projectTitle, baseProjectTitle, thumbnailPath, screenshotsJson, attachmentsJson,
        youtubeUrlsJson, relatedLinksJson, teacherComment, contentHash,
        status, verifiedAt, errorMessage, draftSeq, sessionResultsJson,
        hasLegacyUnknownSessionHistory, legacyHistoryMetaJson,
        historyCorrupted, historyCorruptedReason, approvedSessionNumber,
        pendingPortalConfirmation, lastPreppedFolderDigest,
        lastDriveUploadedDigest, lastWebDeployedDigest,
        lastGxGamesDeployedDigest, gxGamesGameId, gxGamesStudioId, gxGamesLastVersion, updatedAt
      )
      VALUES (
        @classId, @studentId, @localFolderPath, @matchScore, @isConfirmedByTeacher,
        @projectTitle, @baseProjectTitle, @thumbnailPath, @screenshotsJson, @attachmentsJson,
        @youtubeUrlsJson, @relatedLinksJson, @teacherComment, @contentHash,
        @status, @verifiedAt, @errorMessage, @draftSeq, @sessionResultsJson,
        @hasLegacyUnknownSessionHistory, @legacyHistoryMetaJson,
        @historyCorrupted, @historyCorruptedReason, @approvedSessionNumber,
        @pendingPortalConfirmation, @lastPreppedFolderDigest,
        @lastDriveUploadedDigest, @lastWebDeployedDigest,
        @lastGxGamesDeployedDigest, @gxGamesGameId, @gxGamesStudioId, @gxGamesLastVersion, datetime('now', 'localtime')
      )
      ON CONFLICT(classId, studentId) DO UPDATE SET
        localFolderPath = excluded.localFolderPath,
        matchScore = excluded.matchScore,
        isConfirmedByTeacher = excluded.isConfirmedByTeacher,
        projectTitle = excluded.projectTitle,
        baseProjectTitle = excluded.baseProjectTitle,
        thumbnailPath = excluded.thumbnailPath,
        screenshotsJson = excluded.screenshotsJson,
        attachmentsJson = excluded.attachmentsJson,
        youtubeUrlsJson = excluded.youtubeUrlsJson,
        relatedLinksJson = excluded.relatedLinksJson,
        teacherComment = excluded.teacherComment,
        contentHash = excluded.contentHash,
        status = excluded.status,
        verifiedAt = excluded.verifiedAt,
        errorMessage = excluded.errorMessage,
        draftSeq = excluded.draftSeq,
        sessionResultsJson = excluded.sessionResultsJson,
        hasLegacyUnknownSessionHistory = excluded.hasLegacyUnknownSessionHistory,
        legacyHistoryMetaJson = excluded.legacyHistoryMetaJson,
        historyCorrupted = excluded.historyCorrupted,
        historyCorruptedReason = excluded.historyCorruptedReason,
        approvedSessionNumber = excluded.approvedSessionNumber,
        pendingPortalConfirmation = excluded.pendingPortalConfirmation,
        lastPreppedFolderDigest = excluded.lastPreppedFolderDigest,
        lastDriveUploadedDigest = excluded.lastDriveUploadedDigest,
        lastWebDeployedDigest = excluded.lastWebDeployedDigest,
        lastGxGamesDeployedDigest = excluded.lastGxGamesDeployedDigest,
        gxGamesGameId = excluded.gxGamesGameId,
        gxGamesStudioId = excluded.gxGamesStudioId,
        gxGamesLastVersion = excluded.gxGamesLastVersion,
        updatedAt = datetime('now', 'localtime')
    `);
    const res = stmt.run({
      classId: record.classId,
      studentId: record.studentId,
      localFolderPath: record.localFolderPath ?? "",
      matchScore: record.matchScore ?? 0.0,
      isConfirmedByTeacher: record.isConfirmedByTeacher ?? 0,
      projectTitle: record.projectTitle ?? "",
      baseProjectTitle: computedBaseTitle,
      thumbnailPath: record.thumbnailPath ?? "",
      screenshotsJson: record.screenshotsJson ?? "[]",
      attachmentsJson: record.attachmentsJson ?? "[]",
      youtubeUrlsJson: record.youtubeUrlsJson ?? "[]",
      relatedLinksJson: record.relatedLinksJson ?? "[]",
      teacherComment: record.teacherComment ?? "",
      contentHash: targetHash,
      status: targetStatus,
      verifiedAt: targetVerifiedAt,
      errorMessage: record.errorMessage ?? null,
      draftSeq: nextDraftSeq,
      sessionResultsJson: nextSessionResultsJson,
      hasLegacyUnknownSessionHistory: nextHasLegacyUnknown,
      legacyHistoryMetaJson: nextLegacyMetaJson,
      historyCorrupted: nextHistoryCorrupted,
      historyCorruptedReason: nextHistoryCorruptedReason,
      approvedSessionNumber: targetApprovedSessionNumber,
      pendingPortalConfirmation: nextPendingPortalConfirmation,
      lastPreppedFolderDigest: nextLastPreppedFolderDigest,
      lastDriveUploadedDigest: nextLastDriveUploadedDigest,
      lastWebDeployedDigest: nextLastWebDeployedDigest,
      lastGxGamesDeployedDigest: nextLastGxGamesDeployedDigest,
      gxGamesGameId: nextGxGamesGameId,
      gxGamesStudioId: nextGxGamesStudioId,
      gxGamesLastVersion: nextGxGamesLastVersion,
    });

    return res;
  },

  /**
   * Safe shared-resource updater for background tools (capture-screenshots, upload-drive, deploy-web, student-portal, scan).
   * Updates only shared resource columns in spck_uploads, verifies folder binding (T16), and NEVER overwrites
   * session submission history or edited session comments/titles (T01, T07).
   */
  updateSharedResources(
    paramsOrClassId:
      | string
      | {
          classId: string;
          studentId: string;
          expectedFolderPath?: string;
          expectedDraftSeq?: number;
          expectedThumbnailPath?: string;
          expectedIsConfirmedByTeacher?: number;
          expectedTargetSessionVersion?: number | null;
          expectedTargetSessionStatus?: string | null;
          expectedTargetSessionFolderPath?: string;
          targetSessionScopedOnly?: boolean;
          localFolderPath?: string;
          matchScore?: number;
          isConfirmedByTeacher?: number;
          baseProjectTitle?: string;
          thumbnailPath?: string;
          screenshotsJson?: string;
          attachmentsJson?: string;
          youtubeUrlsJson?: string;
          relatedLinksJson?: string;
          lastPreppedFolderDigest?: string;
          lastDriveUploadedDigest?: string;
          lastWebDeployedDigest?: string;
          lastGxGamesDeployedDigest?: string;
          gxGamesGameId?: string;
          gxGamesStudioId?: string;
          gxGamesLastVersion?: string;
          syncSessionNumber?: SpckSessionSlotNumber;
          forceSyncTargetSession?: boolean;
          syncAllUnverifiedSessions?: boolean;
          syncThumbnailOnly?: boolean;
        },
    studentIdArg?: string,
    patchArg?: {
      localFolderPath?: string;
      matchScore?: number;
      isConfirmedByTeacher?: number;
      baseProjectTitle?: string;
      thumbnailPath?: string;
      screenshotsJson?: string;
      attachmentsJson?: string;
      youtubeUrlsJson?: string;
      relatedLinksJson?: string;
      lastPreppedFolderDigest?: string;
      lastDriveUploadedDigest?: string;
      lastWebDeployedDigest?: string;
      lastGxGamesDeployedDigest?: string;
      gxGamesGameId?: string;
      gxGamesStudioId?: string;
      gxGamesLastVersion?: string;
      syncSessionNumber?: SpckSessionSlotNumber;
      forceSyncTargetSession?: boolean;
      syncAllUnverifiedSessions?: boolean;
      syncThumbnailOnly?: boolean;
      expectedTargetSessionVersion?: number | null;
      expectedTargetSessionStatus?: string | null;
      expectedTargetSessionFolderPath?: string;
      targetSessionScopedOnly?: boolean;
    },
    expectedFolderPathArg?: string
  ): {
    updated: boolean;
    conflict?: boolean;
    conflictReason?: "FOLDER_CONFLICT";
    conflictingStudentIds?: string[];
    conflictingStudentNames?: string[];
    reason?: string;
    record?: SpckUploadRecord;
  } {
    const params =
      typeof paramsOrClassId === "string"
        ? {
            classId: paramsOrClassId,
            studentId: String(studentIdArg || ""),
            expectedFolderPath: expectedFolderPathArg,
            ...(patchArg || {}),
          }
        : paramsOrClassId;
    const db = getDb();

    return runImmediateTransaction(db, () => {
      const existing = this.findOne(params.classId, params.studentId);

      // [Audit v3.9.33 G13] Session-scoped screenshot/resource update when the target session owns
      // its own independent localFolderPath that differs from another session's spck_uploads pool:
      // atomically validate target session folder ownership + lock state and update ONLY the target
      // session row, leaving spck_uploads and all other sessions 100% untouched.
      if (
        params.targetSessionScopedOnly === true &&
        params.syncSessionNumber &&
        isValidSpckSessionSlot(params.syncSessionNumber)
      ) {
        if (
          existing &&
          params.expectedFolderPath !== undefined &&
          normalizeSpckFolderKey(params.expectedFolderPath) !==
            normalizeSpckFolderKey(existing.localFolderPath)
        ) {
          return {
            updated: false,
            reason:
              "Thư mục dự án dùng chung của học viên đã thay đổi trong lúc tác vụ nền đang chạy (chặn ghi đè chéo học viên).",
          };
        }
        const liveTargetSess = spckSessionRepo.findOne(
          params.classId,
          params.studentId,
          params.syncSessionNumber
        );
        if (!liveTargetSess) {
          return {
            updated: false,
            reason: `Không tìm thấy bản nháp Buổi ${params.syncSessionNumber} của học viên để cập nhật ảnh chụp.`,
          };
        }
        const liveTargetFolderKey = normalizeSpckFolderKey(liveTargetSess.localFolderPath);
        if (
          params.expectedTargetSessionFolderPath !== undefined &&
          normalizeSpckFolderKey(params.expectedTargetSessionFolderPath) !== liveTargetFolderKey
        ) {
          return {
            updated: false,
            reason: `Thư mục dự án Buổi ${params.syncSessionNumber} của học viên đã thay đổi trong lúc tác vụ nền đang chạy (chặn ghi đè).`,
          };
        }
        if (liveTargetFolderKey) {
          const otherOwners = findSpckFolderOwnersAtSession(
            params.classId,
            params.syncSessionNumber,
            liveTargetSess.localFolderPath
          ).filter((sid) => sid !== params.studentId);
          if (otherOwners.length > 0) {
            const conflictingStudentIds = Array.from(new Set(otherOwners)).sort();
            const conflictingStudentNames = resolveSpckStudentNamesByIds(
              db,
              params.classId,
              conflictingStudentIds
            );
            const ownerLabels = conflictingStudentIds
              .map((sid, idx) => {
                const name = conflictingStudentNames[idx] || "";
                return name && name !== sid ? `${name} (${sid})` : sid;
              })
              .join(", ");
            return {
              updated: false,
              conflict: true,
              conflictReason: "FOLDER_CONFLICT" as const,
              conflictingStudentIds,
              conflictingStudentNames,
              reason: `Thư mục '${liveTargetSess.localFolderPath}' tại Buổi ${params.syncSessionNumber} đang thuộc sở hữu của học viên khác (${ownerLabels}).`,
              record: existing,
            };
          }
        }
        const allowForceTarget = params.forceSyncTargetSession === true;
        if (
          liveTargetSess.draftStatus === "SAVING" ||
          liveTargetSess.draftStatus === "PENDING_VERIFICATION" ||
          (!allowForceTarget &&
            (liveTargetSess.lastVerifiedAt ||
              liveTargetSess.draftStatus === "APPROVED" ||
              liveTargetSess.draftStatus === "VERIFIED"))
        ) {
          return {
            updated: false,
            reason: `Bản nháp Buổi ${params.syncSessionNumber} đang khóa (${liveTargetSess.draftStatus}) nên không được ghi đè ảnh chụp.`,
            record: existing,
          };
        }
        const nextSessThumb =
          params.thumbnailPath !== undefined ? params.thumbnailPath : liveTargetSess.thumbnailPath;
        const nextSessScreens =
          params.screenshotsJson !== undefined
            ? params.screenshotsJson
            : liveTargetSess.screenshotsJson;
        const shouldDemoteTarget =
          allowForceTarget &&
          (liveTargetSess.draftStatus === "APPROVED" || liveTargetSess.draftStatus === "VERIFIED");
        db.prepare(
          `UPDATE spck_session_submissions
           SET thumbnailPath = ?,
               screenshotsJson = ?,
               draftVersion = COALESCE(draftVersion, 1) + 1,
               draftStatus = CASE WHEN ? = 1 THEN 'WAITING_APPROVAL' ELSE draftStatus END,
               approvedContentHash = CASE WHEN ? = 1 THEN '' ELSE approvedContentHash END,
               approvedSnapshotJson = CASE WHEN ? = 1 THEN '{}' ELSE approvedSnapshotJson END,
               approvedAt = CASE WHEN ? = 1 THEN NULL ELSE approvedAt END,
               updatedAt = datetime('now', 'localtime')
           WHERE classId = ? AND studentId = ? AND sessionNumber = ?`
        ).run(
          nextSessThumb ?? "",
          nextSessScreens ?? "[]",
          shouldDemoteTarget ? 1 : 0,
          shouldDemoteTarget ? 1 : 0,
          shouldDemoteTarget ? 1 : 0,
          shouldDemoteTarget ? 1 : 0,
          params.classId,
          params.studentId,
          params.syncSessionNumber
        );
        return {
          updated: true,
          record: existing,
        };
      }

      if (!existing) {
        return { updated: false, reason: "Không tìm thấy bản ghi SPCK của học viên." };
      }
      const existingFolderKey = normalizeSpckFolderKey(existing.localFolderPath);
      if (
        params.expectedFolderPath !== undefined &&
        normalizeSpckFolderKey(params.expectedFolderPath) !== existingFolderKey
      ) {
        return {
          updated: false,
          reason: "Thư mục dự án của học viên đã thay đổi trong lúc tác vụ nền đang chạy (chặn ghi đè chéo học viên).",
        };
      }
      // [P1-DRIVE2-SAME-FOLDER-DRIFT] Also detect mid-flight edits on the SAME folder
      // (e.g. teacher manually updated thumbnailPath, confirmation, or saved a newer draftSeq).
      if (
        params.expectedDraftSeq !== undefined &&
        Number(existing.draftSeq ?? 0) !== Number(params.expectedDraftSeq)
      ) {
        return {
          updated: false,
          reason:
            "Bản ghi SPCK của học viên đã được giáo viên cập nhật trong lúc tác vụ nền đang chạy (draftSeq đã thay đổi, chặn ghi đè).",
        };
      }
      if (
        params.expectedThumbnailPath !== undefined &&
        normalizeSpckFolderKey(existing.thumbnailPath) !==
          normalizeSpckFolderKey(params.expectedThumbnailPath)
      ) {
        return {
          updated: false,
          reason:
            "Ảnh bìa SPCK của học viên đã thay đổi trong lúc tác vụ nền đang chạy (chặn ghi đè lựa chọn của giáo viên).",
        };
      }
      if (
        params.expectedIsConfirmedByTeacher !== undefined &&
        Number(existing.isConfirmedByTeacher ?? 0) !==
          Number(params.expectedIsConfirmedByTeacher)
      ) {
        return {
          updated: false,
          reason:
            "Trạng thái xác nhận thư mục SPCK của học viên đã thay đổi trong lúc tác vụ nền đang chạy (chặn ghi đè).",
        };
      }
      // [F05 + G13] Also guard target session row version/status/folder inside BEGIN IMMEDIATE so mid-flight
      // approvals/edits to spck_session_submissions are atomically rejected!
      if (
        params.syncSessionNumber &&
        isValidSpckSessionSlot(params.syncSessionNumber) &&
        (params.expectedTargetSessionVersion !== undefined ||
          params.expectedTargetSessionStatus !== undefined ||
          params.expectedTargetSessionFolderPath !== undefined)
      ) {
        const liveTargetSess = spckSessionRepo.findOne(
          params.classId,
          params.studentId,
          params.syncSessionNumber
        );
        if (
          params.expectedTargetSessionFolderPath !== undefined &&
          (!liveTargetSess ||
            normalizeSpckFolderKey(liveTargetSess.localFolderPath) !==
              normalizeSpckFolderKey(params.expectedTargetSessionFolderPath))
        ) {
          return {
            updated: false,
            reason: `Thư mục dự án Buổi ${params.syncSessionNumber} của học viên đã thay đổi trong lúc tác vụ nền đang chạy (chặn ghi đè).`,
          };
        }
        if (params.expectedTargetSessionVersion !== undefined) {
          if (params.expectedTargetSessionVersion === null) {
            if (liveTargetSess) {
              return {
                updated: false,
                reason: `Bản nháp Buổi ${params.syncSessionNumber} vừa được giáo viên tạo mới trong lúc tác vụ nền đang chạy (chặn ghi đè).`,
              };
            }
          } else if (
            !liveTargetSess ||
            Number(liveTargetSess.draftVersion ?? 0) !== Number(params.expectedTargetSessionVersion)
          ) {
            return {
              updated: false,
              reason: `Bản nháp Buổi ${params.syncSessionNumber} đã thay đổi phiên bản (draftVersion) trong lúc tác vụ nền đang chạy (chặn ghi đè).`,
            };
          }
        }
        if (
          params.expectedTargetSessionStatus !== undefined &&
          params.expectedTargetSessionStatus !== null &&
          (!liveTargetSess ||
            String(liveTargetSess.draftStatus || "") !== String(params.expectedTargetSessionStatus))
        ) {
          return {
            updated: false,
            reason: `Trạng thái duyệt Buổi ${params.syncSessionNumber} đã thay đổi trong lúc tác vụ nền đang chạy (chặn ghi đè).`,
          };
        }
      }

      const nextThumb = params.thumbnailPath !== undefined ? params.thumbnailPath : existing.thumbnailPath;
      const nextScreens = params.screenshotsJson !== undefined ? params.screenshotsJson : existing.screenshotsJson;
      const nextAttach = params.attachmentsJson !== undefined ? params.attachmentsJson : existing.attachmentsJson;
      const nextYt = params.youtubeUrlsJson !== undefined ? params.youtubeUrlsJson : existing.youtubeUrlsJson;
      const nextLinks = params.relatedLinksJson !== undefined ? params.relatedLinksJson : existing.relatedLinksJson;
      const nextFolder = params.localFolderPath !== undefined ? params.localFolderPath : existing.localFolderPath;
      const nextConfirmed =
        params.isConfirmedByTeacher !== undefined ? params.isConfirmedByTeacher : existing.isConfirmedByTeacher;
      const nextBaseTitle =
        params.baseProjectTitle !== undefined
          ? stripSpckSessionSuffix(params.baseProjectTitle)
          : existing.baseProjectTitle || stripSpckSessionSuffix(existing.projectTitle);
      const nextMatchScore = params.matchScore !== undefined ? params.matchScore : existing.matchScore;
      const nextDigest =
        params.lastPreppedFolderDigest !== undefined
          ? params.lastPreppedFolderDigest
          : existing.lastPreppedFolderDigest ?? "";
      const nextDriveDigest =
        params.lastDriveUploadedDigest !== undefined
          ? params.lastDriveUploadedDigest
          : existing.lastDriveUploadedDigest ?? "";
      const nextWebDigest =
        params.lastWebDeployedDigest !== undefined
          ? params.lastWebDeployedDigest
          : existing.lastWebDeployedDigest ?? "";
      const nextGxDigest =
        params.lastGxGamesDeployedDigest !== undefined
          ? params.lastGxGamesDeployedDigest
          : existing.lastGxGamesDeployedDigest ?? "";
      const nextGxGameId =
        params.gxGamesGameId !== undefined
          ? params.gxGamesGameId
          : existing.gxGamesGameId ?? "";
      const nextGxStudioId =
        params.gxGamesStudioId !== undefined
          ? params.gxGamesStudioId
          : existing.gxGamesStudioId ?? "";
      const nextGxLastVersion =
        params.gxGamesLastVersion !== undefined
          ? params.gxGamesLastVersion
          : existing.gxGamesLastVersion ?? "";

      // [Finding #07] Transactional folder ownership check across BOTH spck_uploads AND spck_session_submissions
      // BEFORE any write to spck_uploads or spck_session_submissions!
      const incomingFolderKey =
        params.localFolderPath !== undefined
          ? normalizeSpckFolderKey(params.localFolderPath)
          : "";
      if (incomingFolderKey) {
        const otherOwnersAnySession = findAllOtherSpckFolderOwnersInClass(
          params.classId,
          params.studentId,
          params.localFolderPath
        );
        const otherOwnersTargetSession =
          params.syncSessionNumber && isValidSpckSessionSlot(params.syncSessionNumber)
            ? findSpckFolderOwnersAtSession(
                params.classId,
                params.syncSessionNumber,
                params.localFolderPath
              ).filter((sid) => sid !== params.studentId)
            : [];
        const otherUploadRows = db
          .prepare(
            `SELECT studentId, localFolderPath
             FROM spck_uploads
             WHERE classId = ? AND studentId != ? AND TRIM(COALESCE(localFolderPath, '')) != ''`
          )
          .all(params.classId, params.studentId) as Array<{
          studentId: string;
          localFolderPath: string;
        }>;
        const otherOwnersInUploads = otherUploadRows
          .filter((r) => normalizeSpckFolderKey(r.localFolderPath) === incomingFolderKey)
          .map((r) => r.studentId);

        const isClaimingNewFolder = incomingFolderKey !== existingFolderKey;
        const conflictingSet = new Set<string>();
        if (isClaimingNewFolder) {
          for (const sid of otherOwnersAnySession) conflictingSet.add(sid);
        } else {
          for (const sid of otherOwnersTargetSession) conflictingSet.add(sid);
          for (const sid of otherOwnersInUploads) conflictingSet.add(sid);
        }

        if (conflictingSet.size > 0) {
          const conflictingStudentIds = Array.from(conflictingSet).sort();
          const conflictingStudentNames = resolveSpckStudentNamesByIds(
            db,
            params.classId,
            conflictingStudentIds
          );
          const ownerLabels = conflictingStudentIds
            .map((sid, idx) => {
              const name = conflictingStudentNames[idx] || "";
              return name && name !== sid ? `${name} (${sid})` : sid;
            })
            .join(", ");
          return {
            updated: false,
            conflict: true,
            conflictReason: "FOLDER_CONFLICT" as const,
            conflictingStudentIds,
            conflictingStudentNames,
            reason: `Thư mục '${params.localFolderPath}' đã thuộc sở hữu của học viên khác (${ownerLabels}). Đã hủy cập nhật tài nguyên chung để tránh trùng chủ thư mục.`,
            record: existing,
          };
        }
      }

      const sessionRowsMap = spckSessionRepo.findByStudent(params.classId, params.studentId);
      const hasAnyApprovedSessionRow = Object.values(sessionRowsMap).some(
        (r) =>
          r &&
          (Boolean(r.lastVerifiedAt) ||
            r.draftStatus === "APPROVED" ||
            r.draftStatus === "SAVING" ||
            r.draftStatus === "VERIFIED" ||
            r.draftStatus === "PENDING_VERIFICATION")
      );

      // [A07 REVERSAL] Whenever a hashed content column on spck_uploads changes while spck_uploads
      // holds APPROVED (or VERIFIED under syncThumbnailOnly), demote spck_uploads out of APPROVED/VERIFIED
      // so spck_uploads NEVER keeps a stale status whose contentHash mismatches its columns (preserving
      // verifiedAt and leaving other sessions' spck_session_submissions rows untouched!).
      const sharedHashedFieldChanged =
        normalizeSpckFolderKey(nextFolder) !== existingFolderKey ||
        Number(nextConfirmed ?? 0) !== Number(existing.isConfirmedByTeacher ?? 0) ||
        String(nextThumb ?? "") !== String(existing.thumbnailPath ?? "") ||
        String(nextScreens ?? "[]") !== String(existing.screenshotsJson ?? "[]") ||
        String(nextAttach ?? "[]") !== String(existing.attachmentsJson ?? "[]") ||
        String(nextYt ?? "[]") !== String(existing.youtubeUrlsJson ?? "[]") ||
        String(nextLinks ?? "[]") !== String(existing.relatedLinksJson ?? "[]");
      const shouldDemoteStaleSharedApproval =
        sharedHashedFieldChanged &&
        (existing.status === "APPROVED" ||
          (params.syncThumbnailOnly === true && existing.status === "VERIFIED"));

      if (hasAnyApprovedSessionRow) {
        // Update only shared resource pool columns so existing per-session approvals remain untouched until teacher explicitly clicks "Dùng tài nguyên mới nhất"
        db.prepare(
          `UPDATE spck_uploads
           SET localFolderPath = ?,
               matchScore = ?,
               isConfirmedByTeacher = ?,
               baseProjectTitle = ?,
               thumbnailPath = ?,
               screenshotsJson = ?,
               attachmentsJson = ?,
               youtubeUrlsJson = ?,
               relatedLinksJson = ?,
               lastPreppedFolderDigest = ?,
               lastDriveUploadedDigest = ?,
               lastWebDeployedDigest = ?,
               lastGxGamesDeployedDigest = ?,
               gxGamesGameId = ?,
               gxGamesStudioId = ?,
               gxGamesLastVersion = ?,
               status = CASE WHEN ? = 1 THEN 'WAITING_APPROVAL' ELSE status END,
               contentHash = CASE WHEN ? = 1 THEN '' ELSE contentHash END,
               approvedSessionNumber = CASE WHEN ? = 1 THEN NULL ELSE approvedSessionNumber END,
               draftSeq = COALESCE(draftSeq, 0) + 1,
               updatedAt = datetime('now', 'localtime')
           WHERE classId = ? AND studentId = ?`
        ).run(
          nextFolder ?? "",
          nextMatchScore ?? 0.0,
          nextConfirmed ?? 0,
          nextBaseTitle ?? "",
          nextThumb ?? "",
          nextScreens ?? "[]",
          nextAttach ?? "[]",
          nextYt ?? "[]",
          nextLinks ?? "[]",
          nextDigest ?? "",
          nextDriveDigest ?? "",
          nextWebDigest ?? "",
          nextGxDigest ?? "",
          nextGxGameId ?? "",
          nextGxStudioId ?? "",
          nextGxLastVersion ?? "",
          shouldDemoteStaleSharedApproval ? 1 : 0,
          shouldDemoteStaleSharedApproval ? 1 : 0,
          shouldDemoteStaleSharedApproval ? 1 : 0,
          params.classId,
          params.studentId
        );
      } else {
        this.upsert({
          ...existing,
          localFolderPath: nextFolder,
          matchScore: nextMatchScore,
          isConfirmedByTeacher: nextConfirmed,
          baseProjectTitle: nextBaseTitle,
          thumbnailPath: nextThumb,
          screenshotsJson: nextScreens,
          attachmentsJson: nextAttach,
          youtubeUrlsJson: nextYt,
          relatedLinksJson: nextLinks,
          lastPreppedFolderDigest: nextDigest,
          lastDriveUploadedDigest: nextDriveDigest,
          lastWebDeployedDigest: nextWebDigest,
          lastGxGamesDeployedDigest: nextGxDigest,
          gxGamesGameId: nextGxGameId,
          gxGamesStudioId: nextGxStudioId,
          gxGamesLastVersion: nextGxLastVersion,
        });
      }

      if (
        (params.syncSessionNumber && isValidSpckSessionSlot(params.syncSessionNumber)) ||
        params.syncAllUnverifiedSessions === true
      ) {
        const nextFolderKey = normalizeSpckFolderKey(nextFolder);
        const isExplicitTargetMode = Boolean(
          params.syncSessionNumber && isValidSpckSessionSlot(params.syncSessionNumber)
        );
        let demotedTargetSlot: SpckSessionSlotNumber | null = null;
        for (const slotNum of [12, 13, 14] as const) {
          const sessRow = spckSessionRepo.findOne(
            params.classId,
            params.studentId,
            slotNum
          );
          if (!sessRow) {
            continue;
          }
          const isTargetSlot =
            Boolean(params.syncSessionNumber) && slotNum === params.syncSessionNumber;
          const allowForceTarget =
            isTargetSlot && params.forceSyncTargetSession === true;
          // [P1-7 Ca 2] Unconditionally protect BOTH SAVING and PENDING_VERIFICATION even when
          // allowForceTarget === true so an in-flight / unverified LMS submission's thumbnail or
          // draftVersion is NEVER mutated behind its submitted hash!
          if (
            sessRow.draftStatus === "SAVING" ||
            sessRow.draftStatus === "PENDING_VERIFICATION" ||
            (!allowForceTarget &&
              (sessRow.lastVerifiedAt ||
                sessRow.draftStatus === "APPROVED" ||
                sessRow.draftStatus === "VERIFIED"))
          ) {
            continue;
          }
          const hasMissingThumbOnDisk =
            Boolean(sessRow.thumbnailPath) && !fs.existsSync(sessRow.thumbnailPath);
          const hasMissingScreenOnDisk = parseSpckPathArraySafe(sessRow.screenshotsJson).some(
            (p) => Boolean(p) && !fs.existsSync(p)
          );

          if (params.syncThumbnailOnly === true) {
            // [Drive-3 + F06 + F10 + A07 + A08] Thumbnail-only propagation:
            // 1. ONLY update the explicit target session (or another unverified session sharing the exact
            //    same non-empty localFolderPath that lacks its own valid non-default thumbnail — EVEN when
            //    syncSessionNumber is omitted in class-wide unscoped sync!).
            // 2. NEVER copy `spck_uploads.screenshotsJson` (`nextScreens`) onto ANY session slot; instead
            //    compute each updated session slot's `screenshotsJson` strictly from THAT session's own
            //    `sessRow.thumbnailPath` and `sessRow.screenshotsJson`!
            const sessFolderKey = normalizeSpckFolderKey(sessRow.localFolderPath);
            const eligibleForThumbSync = isTargetSlot
              ? (!sessFolderKey && !nextFolderKey) ||
                (Boolean(nextFolderKey) && sessFolderKey === nextFolderKey) ||
                (!sessFolderKey && !existingFolderKey && Boolean(nextFolderKey))
              : params.syncAllUnverifiedSessions === true &&
                Boolean(nextFolderKey) &&
                Boolean(sessFolderKey) &&
                sessFolderKey === nextFolderKey;
            if (!eligibleForThumbSync) {
              continue;
            }
            const sessThumbTrimmed = String(sessRow.thumbnailPath || "").trim();
            const sessHasOwnValidNonDefaultThumb =
              Boolean(sessThumbTrimmed) &&
              path.basename(sessThumbTrimmed).toLowerCase() !== "default-spck-thumbnail.png" &&
              !hasMissingThumbOnDisk;
            if (!isTargetSlot && sessHasOwnValidNonDefaultThumb) {
              continue;
            }
            const computeOwnSessionGallery = (
              prevSessionThumb: string | null | undefined,
              newSessionThumb: string,
              rawSessionScreensJson: string | null | undefined
            ): string => {
              const samePath = (a: string, b: string): boolean => {
                try {
                  return path.resolve(a).toLowerCase() === path.resolve(b).toLowerCase();
                } catch {
                  return a.trim().toLowerCase() === b.trim().toLowerCase();
                }
              };
              const nextClean = String(newSessionThumb || "").trim();
              let gallery = parseSpckPathArraySafe(rawSessionScreensJson).filter((p) => {
                if (!p) return false;
                if (nextClean && samePath(p, nextClean)) return false;
                if (/[\\/]_spck_owner_uploads[\\/]thumb_gdrive_/i.test(p)) return false;
                try {
                  return fs.existsSync(p);
                } catch {
                  return false;
                }
              });
              const prevClean = String(prevSessionThumb || "").trim();
              if (
                prevClean &&
                (!nextClean || !samePath(prevClean, nextClean)) &&
                /[\\/]_spck_app_shots[\\/]/i.test(prevClean) &&
                !gallery.some((g) => samePath(g, prevClean))
              ) {
                try {
                  if (fs.existsSync(prevClean)) {
                    gallery = [prevClean, ...gallery];
                  }
                } catch {}
              }
              if (gallery.length > 10) {
                gallery = gallery.slice(0, 10);
              }
              return JSON.stringify(gallery);
            };
            const nextScreensForSlot = computeOwnSessionGallery(
              sessRow.thumbnailPath,
              nextThumb ?? "",
              sessRow.screenshotsJson
            );
            const needsThumbPatch =
              (sessRow.thumbnailPath || "") !== (nextThumb || "") ||
              (sessRow.screenshotsJson || "[]") !== nextScreensForSlot ||
              hasMissingThumbOnDisk ||
              hasMissingScreenOnDisk;
            if (!needsThumbPatch) {
              continue;
            }
            const shouldDemoteTarget =
              allowForceTarget &&
              (sessRow.draftStatus === "APPROVED" || sessRow.draftStatus === "VERIFIED");
            if (shouldDemoteTarget) {
              demotedTargetSlot = slotNum;
            }
            db.prepare(
              `UPDATE spck_session_submissions
               SET thumbnailPath = ?,
                   screenshotsJson = ?,
                   draftVersion = COALESCE(draftVersion, 1) + 1,
                   draftStatus = CASE WHEN ? = 1 THEN 'WAITING_APPROVAL' ELSE draftStatus END,
                   approvedContentHash = CASE WHEN ? = 1 THEN '' ELSE approvedContentHash END,
                   approvedSnapshotJson = CASE WHEN ? = 1 THEN '{}' ELSE approvedSnapshotJson END,
                   approvedAt = CASE WHEN ? = 1 THEN NULL ELSE approvedAt END,
                   updatedAt = datetime('now', 'localtime')
               WHERE classId = ? AND studentId = ? AND sessionNumber = ?`
            ).run(
              nextThumb ?? "",
              nextScreensForSlot,
              shouldDemoteTarget ? 1 : 0,
              shouldDemoteTarget ? 1 : 0,
              shouldDemoteTarget ? 1 : 0,
              shouldDemoteTarget ? 1 : 0,
              params.classId,
              params.studentId,
              slotNum
            );
            continue;
          }

          const sessFolderKey = normalizeSpckFolderKey(sessRow.localFolderPath);
          const sharesSameNonEmptyFolder =
            Boolean(nextFolderKey) &&
            Boolean(sessFolderKey) &&
            sessFolderKey === nextFolderKey;
          if (
            isTargetSlot ||
            (sharesSameNonEmptyFolder &&
              (params.syncAllUnverifiedSessions === true ||
                hasMissingThumbOnDisk ||
                hasMissingScreenOnDisk)) ||
            (!isExplicitTargetMode &&
              !sessFolderKey &&
              (hasMissingThumbOnDisk || hasMissingScreenOnDisk))
          ) {
            spckSessionRepo.syncLatestSharedResourcesToSessionDraft(
              params.classId,
              params.studentId,
              slotNum
            );
          }
        }
        // [F05 + F10] Keep spck_uploads consistent when allowForceTarget demotes an APPROVED/VERIFIED
        // target session (preserving verifiedAt & verified snapshot history).
        if (demotedTargetSlot !== null) {
          const refreshedSessions = spckSessionRepo.findByStudent(
            params.classId,
            params.studentId
          );
          const hasOtherProtectedSession = ([12, 13, 14] as const).some((sn) => {
            if (sn === demotedTargetSlot) return false;
            const sr = refreshedSessions[String(sn) as "12" | "13" | "14"];
            return Boolean(
              sr &&
                (sr.draftStatus === "APPROVED" ||
                  sr.draftStatus === "VERIFIED" ||
                  sr.draftStatus === "PENDING_VERIFICATION" ||
                  sr.draftStatus === "SAVING")
            );
          });
          if (
            existing.approvedSessionNumber === demotedTargetSlot ||
            !hasOtherProtectedSession
          ) {
            db.prepare(
              `UPDATE spck_uploads
               SET status = 'WAITING_APPROVAL',
                   contentHash = '',
                   approvedSessionNumber = NULL,
                   updatedAt = datetime('now', 'localtime')
               WHERE classId = ? AND studentId = ? AND status IN ('APPROVED', 'VERIFIED')`
            ).run(params.classId, params.studentId);
          }
        }
      }

      return {
        updated: true,
        record: this.findOne(params.classId, params.studentId),
      };
    });
  },

  markFolderPrepped(classId: string, studentId: string, folderDigest: string) {
    if (!classId || !studentId) return;
    const db = getDb();
    db.prepare(
      `UPDATE spck_uploads
       SET lastPreppedFolderDigest = ?, updatedAt = datetime('now', 'localtime')
       WHERE classId = ? AND studentId = ?`
    ).run(String(folderDigest ?? ""), classId, studentId);
  },

  findByClass(classId: string): SpckUploadRecord[] {
    const db = getDb();
    return db
      .prepare(`SELECT * FROM spck_uploads WHERE classId = ? ORDER BY studentId ASC`)
      .all(classId) as SpckUploadRecord[];
  },

  findOne(classId: string, studentId: string): SpckUploadRecord | undefined {
    const db = getDb();
    return db
      .prepare(`SELECT * FROM spck_uploads WHERE classId = ? AND studentId = ?`)
      .get(classId, studentId) as SpckUploadRecord | undefined;
  },

  markVerified(
    classId: string,
    studentId: string,
    expectedContentHash?: string,
    sessionNumber?: number,
    lmsWorkId?: string | null
  ) {
    const db = getDb();
    const current = db
      .prepare(`SELECT * FROM spck_uploads WHERE classId = ? AND studentId = ?`)
      .get(classId, studentId) as SpckUploadRecord | undefined;

    const slot =
      sessionNumber !== undefined && isValidSpckSessionSlot(sessionNumber)
        ? (Number(sessionNumber) as SpckSessionSlotNumber)
        : undefined;
    const sessRow = slot ? spckSessionRepo.findOne(classId, studentId, slot) : undefined;

    const isSessionRowValid =
      Boolean(
        slot &&
          sessRow &&
          (sessRow.draftStatus === "APPROVED" ||
            sessRow.draftStatus === "SAVING" ||
            sessRow.draftStatus === "PENDING_VERIFICATION" ||
            sessRow.draftStatus === "FAILED") &&
          verifySpckSessionIntegrity(sessRow, slot) &&
          (expectedContentHash === undefined ||
            sessRow.approvedContentHash === expectedContentHash ||
            computeSpckContentHash(sessRow) === expectedContentHash)
      );

    const sharedTargetsDifferentSession = Boolean(
      slot &&
        current?.approvedSessionNumber &&
        Number(current.approvedSessionNumber) !== slot
    );

    const isLegacyCurrentValid =
      Boolean(
        current &&
          !sharedTargetsDifferentSession &&
          (current.status === "APPROVED" ||
            current.status === "SAVING" ||
            current.status === "PENDING_VERIFICATION" ||
            current.status === "FAILED") &&
          verifySpckContentIntegrity(current) &&
          (expectedContentHash === undefined || current.contentHash === expectedContentHash)
      );

    if (!current || (!isSessionRowValid && !isLegacyCurrentValid)) {
      return { changes: 0, lastInsertRowid: 0 };
    }

    const nowRow = db
      .prepare(`SELECT datetime('now', 'localtime') AS nowStr`)
      .get() as { nowStr: string };
    const nowStr = nowRow?.nowStr || new Date().toISOString();

    const verifiedHash =
      expectedContentHash ||
      (isSessionRowValid ? sessRow!.approvedContentHash : current.contentHash) ||
      "";

    let nextSessionResultsJson = current.sessionResultsJson || "{}";
    if (slot) {
      const sessKey = String(slot) as "12" | "13" | "14";
      const parsedMap = parseSpckSessionResults(current.sessionResultsJson);
      parsedMap[sessKey] = {
        sessionNumber: slot,
        status: "VERIFIED",
        submittedContentHash: verifiedHash,
        verifiedAt: nowStr,
        lastVerifiedContentHash: verifiedHash,
        lastVerifiedAt: nowStr,
        lmsWorkId: lmsWorkId ?? null,
        updatedAt: nowStr,
        errorMessage: null,
      };
      nextSessionResultsJson = JSON.stringify(parsedMap);

      const sourceUploadForSnapshot: SpckUploadRecord = isSessionRowValid
        ? {
            ...current,
            localFolderPath: sessRow!.localFolderPath || current.localFolderPath,
            isConfirmedByTeacher:
              sessRow!.isConfirmedByTeacher ?? current.isConfirmedByTeacher,
            projectTitle: sessRow!.projectTitle || current.projectTitle,
            thumbnailPath: sessRow!.thumbnailPath || current.thumbnailPath,
            screenshotsJson: sessRow!.screenshotsJson || current.screenshotsJson,
            attachmentsJson: sessRow!.attachmentsJson || current.attachmentsJson,
            youtubeUrlsJson: sessRow!.youtubeUrlsJson || current.youtubeUrlsJson,
            relatedLinksJson: sessRow!.relatedLinksJson || current.relatedLinksJson,
            teacherComment: sessRow!.teacherComment || current.teacherComment,
            contentHash: verifiedHash,
          }
        : current;

      spckSessionRepo.markSessionVerifiedFromUpload(
        classId,
        studentId,
        slot,
        sourceUploadForSnapshot,
        nowStr,
        lmsWorkId ?? null
      );
    }

    if (
      !sharedTargetsDifferentSession &&
      (isLegacyCurrentValid || !slot || Number(current.approvedSessionNumber) === slot)
    ) {
      return db
        .prepare(`
          UPDATE spck_uploads
          SET status = 'VERIFIED',
              verifiedAt = ?,
              errorMessage = NULL,
              sessionResultsJson = ?,
              updatedAt = ?
          WHERE classId = ? AND studentId = ?
        `)
        .run(nowStr, nextSessionResultsJson, nowStr, classId, studentId);
    }

    return db
      .prepare(`
        UPDATE spck_uploads
        SET sessionResultsJson = ?,
            updatedAt = ?
        WHERE classId = ? AND studentId = ?
      `)
      .run(nextSessionResultsJson, nowStr, classId, studentId);
  },

  markPendingVerification(
    classId: string,
    studentId: string,
    expectedContentHash: string | undefined,
    sessionNumber: number | undefined,
    lmsWorkId: string | null | undefined,
    pendingMessage: string
  ) {
    const db = getDb();
    const current = db
      .prepare(`SELECT * FROM spck_uploads WHERE classId = ? AND studentId = ?`)
      .get(classId, studentId) as SpckUploadRecord | undefined;

    const slot =
      sessionNumber !== undefined && isValidSpckSessionSlot(sessionNumber)
        ? (Number(sessionNumber) as SpckSessionSlotNumber)
        : undefined;
    const sessRow = slot ? spckSessionRepo.findOne(classId, studentId, slot) : undefined;

    const isSessionRowValid = Boolean(
      slot &&
        sessRow &&
        (sessRow.draftStatus === "APPROVED" ||
          sessRow.draftStatus === "SAVING" ||
          sessRow.draftStatus === "PENDING_VERIFICATION" ||
          sessRow.draftStatus === "FAILED") &&
        verifySpckSessionIntegrity(sessRow, slot) &&
        (expectedContentHash === undefined ||
          sessRow.approvedContentHash === expectedContentHash ||
          computeSpckContentHash(sessRow) === expectedContentHash)
    );

    const sharedTargetsDifferentSession = Boolean(
      slot &&
        current?.approvedSessionNumber &&
        Number(current.approvedSessionNumber) !== slot
    );

    const isLegacyCurrentValid = Boolean(
      current &&
        !sharedTargetsDifferentSession &&
        (current.status === "APPROVED" ||
          current.status === "SAVING" ||
          current.status === "PENDING_VERIFICATION" ||
          current.status === "FAILED") &&
        verifySpckContentIntegrity(current) &&
        (expectedContentHash === undefined || current.contentHash === expectedContentHash)
    );

    if (!current || (!isSessionRowValid && !isLegacyCurrentValid)) {
      return { changes: 0, lastInsertRowid: 0 };
    }

    const nowRow = db
      .prepare(`SELECT datetime('now', 'localtime') AS nowStr`)
      .get() as { nowStr: string };
    const nowStr = nowRow?.nowStr || new Date().toISOString();

    const submittedHash =
      expectedContentHash ||
      (isSessionRowValid ? sessRow!.approvedContentHash : current.contentHash) ||
      "";
    const cleanWorkId = String(lmsWorkId || "").trim() || null;

    let nextSessionResultsJson = current.sessionResultsJson || "{}";
    if (slot) {
      const sessKey = String(slot) as "12" | "13" | "14";
      const parsedMap = parseSpckSessionResults(current.sessionResultsJson);
      const prev = parsedMap[sessKey];
      parsedMap[sessKey] = {
        sessionNumber: slot,
        status: "PENDING_VERIFICATION",
        submittedContentHash: submittedHash,
        verifiedAt: prev?.status === "VERIFIED" ? prev.verifiedAt : prev?.lastVerifiedAt ?? null,
        lastVerifiedContentHash:
          prev?.status === "VERIFIED"
            ? prev.submittedContentHash
            : prev?.lastVerifiedContentHash ?? null,
        lastVerifiedAt:
          prev?.status === "VERIFIED" ? prev.verifiedAt : prev?.lastVerifiedAt ?? null,
        lmsWorkId: cleanWorkId ?? prev?.lmsWorkId ?? null,
        updatedAt: nowStr,
        errorMessage: pendingMessage,
      };
      nextSessionResultsJson = JSON.stringify(parsedMap);

      spckSessionRepo.markSessionPendingVerificationFromUpload(
        classId,
        studentId,
        slot,
        submittedHash,
        pendingMessage,
        nowStr,
        cleanWorkId
      );
    }

    if (
      !sharedTargetsDifferentSession &&
      (isLegacyCurrentValid || !slot || Number(current.approvedSessionNumber) === slot)
    ) {
      return db
        .prepare(`
          UPDATE spck_uploads
          SET status = 'PENDING_VERIFICATION',
              errorMessage = ?,
              sessionResultsJson = ?,
              updatedAt = ?
          WHERE classId = ? AND studentId = ?
        `)
        .run(pendingMessage, nextSessionResultsJson, nowStr, classId, studentId);
    }

    return db
      .prepare(`
        UPDATE spck_uploads
        SET sessionResultsJson = ?,
            updatedAt = ?
        WHERE classId = ? AND studentId = ?
      `)
      .run(nextSessionResultsJson, nowStr, classId, studentId);
  },

  recordSessionFailure(
    classId: string,
    studentId: string,
    sessionNumber: number | undefined,
    attemptedContentHash: string,
    errorMessage: string
  ) {
    const db = getDb();
    const current = db
      .prepare(`SELECT * FROM spck_uploads WHERE classId = ? AND studentId = ?`)
      .get(classId, studentId) as SpckUploadRecord | undefined;

    const slot =
      sessionNumber !== undefined && isValidSpckSessionSlot(sessionNumber)
        ? (Number(sessionNumber) as SpckSessionSlotNumber)
        : undefined;
    const sessRow = slot ? spckSessionRepo.findOne(classId, studentId, slot) : undefined;
    const isSessionMatch = Boolean(
      slot && sessRow && sessRow.approvedContentHash === attemptedContentHash
    );
    const sharedTargetsDifferentSession = Boolean(
      slot &&
        current?.approvedSessionNumber &&
        Number(current.approvedSessionNumber) !== slot
    );
    const isCurrentMatch = Boolean(
      current && !sharedTargetsDifferentSession && current.contentHash === attemptedContentHash
    );

    if (!current || (!isSessionMatch && !isCurrentMatch)) {
      return { changes: 0, lastInsertRowid: 0 };
    }

    const nowRow = db
      .prepare(`SELECT datetime('now', 'localtime') AS nowStr`)
      .get() as { nowStr: string };
    const nowStr = nowRow?.nowStr || new Date().toISOString();

    let nextSessionResultsJson = current.sessionResultsJson || "{}";
    if (slot) {
      const sessKey = String(slot) as "12" | "13" | "14";
      const parsedMap = parseSpckSessionResults(current.sessionResultsJson);
      const prev = parsedMap[sessKey];
      parsedMap[sessKey] = {
        sessionNumber: slot,
        status: "FAILED",
        submittedContentHash: attemptedContentHash,
        verifiedAt: prev?.status === "VERIFIED" ? prev.verifiedAt : prev?.lastVerifiedAt ?? null,
        lastVerifiedContentHash:
          prev?.status === "VERIFIED"
            ? prev.submittedContentHash
            : prev?.lastVerifiedContentHash ?? null,
        lastVerifiedAt:
          prev?.status === "VERIFIED" ? prev.verifiedAt : prev?.lastVerifiedAt ?? null,
        lmsWorkId: prev?.lmsWorkId ?? null,
        updatedAt: nowStr,
        errorMessage,
      };
      nextSessionResultsJson = JSON.stringify(parsedMap);

      spckSessionRepo.recordSessionFailedFromUpload(
        classId,
        studentId,
        slot,
        attemptedContentHash,
        errorMessage,
        nowStr
      );
    }

    if (
      !sharedTargetsDifferentSession &&
      (isCurrentMatch || !slot || Number(current.approvedSessionNumber) === slot)
    ) {
      return db
        .prepare(`
          UPDATE spck_uploads
          SET status = 'FAILED',
              errorMessage = ?,
              sessionResultsJson = ?,
              updatedAt = ?
          WHERE classId = ? AND studentId = ?
        `)
        .run(errorMessage, nextSessionResultsJson, nowStr, classId, studentId);
    }

    return db
      .prepare(`
        UPDATE spck_uploads
        SET sessionResultsJson = ?,
            updatedAt = ?
        WHERE classId = ? AND studentId = ?
      `)
      .run(nextSessionResultsJson, nowStr, classId, studentId);
  },
};

export interface SpckSessionHistoryCellSummary {
  sessionNumber: SpckSessionSlotNumber;
  stageNumber: SpckStageNumber;
  stageCode: SpckStageCode;
  displayState:
    | "VERIFIED"
    | "VERIFIED_WITH_UNSUBMITTED_EDITS"
    | "VERIFIED_FILE_DRIFT"
    | "PENDING_VERIFICATION"
    | "FAILED_AFTER_VERIFIED"
    | "FAILED"
    | "ABSENT_EXEMPT"
    | "UNKNOWN_LEGACY"
    | "CORRUPTED"
    | "NOT_SUBMITTED";
  badgeLabel: string;
  attendanceStatus?: "PRESENT" | "ABSENT" | null;
  draftStatus: SpckSessionSubmissionRecord["draftStatus"];
  draftVersion: number;
  isDraftInitialized: boolean;
  hasUnsubmittedChanges: boolean;
  hasNewerSharedResources: boolean;
  hasFileDriftAfterVerified: boolean;
  driftedFiles: string[];
  lastAttemptStatus: "VERIFIED" | "PENDING_VERIFICATION" | "FAILED" | null;
  lastAttemptAt: string | null;
  lastErrorMessage: string | null;
  lastVerifiedHash: string | null;
  lastVerifiedAt: string | null;
  lastVerifiedLmsWorkId: string | null;
  lastVerifiedSnapshot: SpckSubmissionSnapshot | null;
  missingLegacySnapshot: boolean;
}

export interface SpckLmsWriteReceiptRecord {
  id?: number;
  classId: string;
  studentId: string;
  sessionNumber: SpckSessionSlotNumber;
  lmsWorkId: string;
  operation: "CREATE" | "UPDATE";
  submittedDraftVersion: number | null;
  submittedContentHash: string;
  status: "UNVERIFIED" | "VERIFIED" | "CLEARED";
  errorReason: string | null;
  createdAt?: string;
  updatedAt?: string;
}

export const spckLmsReceiptRepo = {
  recordUnverified(params: {
    classId: string;
    studentId: string;
    sessionNumber: unknown;
    lmsWorkId: string;
    operation: "CREATE" | "UPDATE";
    submittedDraftVersion?: number | null;
    submittedContentHash?: string;
    errorReason?: string | null;
  }): SpckLmsWriteReceiptRecord {
    const sessionNumber = parseSpckSessionSlotStrict(
      params.sessionNumber,
      "spckLmsReceiptRepo.recordUnverified"
    );
    const cleanClassId = String(params.classId || "").trim();
    const cleanStudentId = String(params.studentId || "").trim();
    const cleanWorkId = String(params.lmsWorkId || "").trim();
    if (!cleanClassId || !cleanStudentId || !cleanWorkId) {
      throw new Error("spckLmsReceiptRepo.recordUnverified requires classId, studentId, and lmsWorkId.");
    }
    const cleanOp: "CREATE" | "UPDATE" = params.operation === "UPDATE" ? "UPDATE" : "CREATE";
    const cleanDraftVersion =
      typeof params.submittedDraftVersion === "number" && Number.isFinite(params.submittedDraftVersion)
        ? Math.floor(params.submittedDraftVersion)
        : null;
    const cleanHash = String(params.submittedContentHash || "");
    const cleanErr = params.errorReason ? String(params.errorReason) : null;

    const db = getDb();
    db.prepare(
      `INSERT INTO spck_lms_write_receipts (
        classId, studentId, sessionNumber, lmsWorkId, operation,
        submittedDraftVersion, submittedContentHash, status, errorReason,
        createdAt, updatedAt
      ) VALUES (
        ?, ?, ?, ?, ?,
        ?, ?, 'UNVERIFIED', ?,
        datetime('now', 'localtime'), datetime('now', 'localtime')
      )
      ON CONFLICT(classId, studentId, sessionNumber) DO UPDATE SET
        lmsWorkId = excluded.lmsWorkId,
        operation = excluded.operation,
        submittedDraftVersion = excluded.submittedDraftVersion,
        submittedContentHash = excluded.submittedContentHash,
        status = 'UNVERIFIED',
        errorReason = excluded.errorReason,
        updatedAt = datetime('now', 'localtime')`
    ).run(
      cleanClassId,
      cleanStudentId,
      sessionNumber,
      cleanWorkId,
      cleanOp,
      cleanDraftVersion,
      cleanHash,
      cleanErr
    );

    return this.findOne(cleanClassId, cleanStudentId, sessionNumber)!;
  },

  recordInFlight(params: {
    classId: string;
    studentId: string;
    sessionNumber: unknown;
    operation: "CREATE" | "UPDATE";
    submittedDraftVersion?: number | null;
    submittedContentHash?: string;
    errorReason?: string | null;
  }): SpckLmsWriteReceiptRecord {
    const sessionNumber = parseSpckSessionSlotStrict(
      params.sessionNumber,
      "spckLmsReceiptRepo.recordInFlight"
    );
    const cleanClassId = String(params.classId || "").trim();
    const cleanStudentId = String(params.studentId || "").trim();
    if (!cleanClassId || !cleanStudentId) {
      throw new Error("spckLmsReceiptRepo.recordInFlight requires classId and studentId.");
    }
    const cleanOp: "CREATE" | "UPDATE" = params.operation === "UPDATE" ? "UPDATE" : "CREATE";
    const cleanDraftVersion =
      typeof params.submittedDraftVersion === "number" && Number.isFinite(params.submittedDraftVersion)
        ? Math.floor(params.submittedDraftVersion)
        : null;
    const cleanHash = String(params.submittedContentHash || "");
    const cleanErr = params.errorReason ? String(params.errorReason) : null;

    const db = getDb();
    // [LMS-2] Persist durable in-flight UNVERIFIED receipt (lmsWorkId = '') BEFORE network send.
    // NEVER overwrite an existing UNVERIFIED receipt that already carries a real non-empty lmsWorkId!
    db.prepare(
      `INSERT INTO spck_lms_write_receipts (
        classId, studentId, sessionNumber, lmsWorkId, operation,
        submittedDraftVersion, submittedContentHash, status, errorReason,
        createdAt, updatedAt
      ) VALUES (
        ?, ?, ?, '', ?,
        ?, ?, 'UNVERIFIED', ?,
        datetime('now', 'localtime'), datetime('now', 'localtime')
      )
      ON CONFLICT(classId, studentId, sessionNumber) DO UPDATE SET
        lmsWorkId = CASE
          WHEN spck_lms_write_receipts.status = 'UNVERIFIED'
           AND TRIM(COALESCE(spck_lms_write_receipts.lmsWorkId, '')) != ''
          THEN spck_lms_write_receipts.lmsWorkId
          ELSE ''
        END,
        operation = excluded.operation,
        submittedDraftVersion = excluded.submittedDraftVersion,
        submittedContentHash = excluded.submittedContentHash,
        status = 'UNVERIFIED',
        errorReason = excluded.errorReason,
        updatedAt = datetime('now', 'localtime')`
    ).run(
      cleanClassId,
      cleanStudentId,
      sessionNumber,
      cleanOp,
      cleanDraftVersion,
      cleanHash,
      cleanErr
    );

    return this.findOne(cleanClassId, cleanStudentId, sessionNumber)!;
  },

  clearInFlight(
    classId: string,
    studentId: string,
    rawSessionNumber: unknown
  ) {
    const sessionNumber = parseSpckSessionSlotStrict(
      rawSessionNumber,
      "spckLmsReceiptRepo.clearInFlight"
    );
    const db = getDb();
    // [LMS-2] ONLY clear unknown-ID in-flight rows (lmsWorkId = ''); NEVER clear a known-ID UNVERIFIED receipt!
    return db
      .prepare(
        `UPDATE spck_lms_write_receipts
         SET status = 'CLEARED',
             errorReason = NULL,
             updatedAt = datetime('now', 'localtime')
         WHERE classId = ? AND studentId = ? AND sessionNumber = ?
           AND status = 'UNVERIFIED'
           AND TRIM(COALESCE(lmsWorkId, '')) = ''`
      )
      .run(classId, studentId, sessionNumber);
  },

  findOne(
    classId: string,
    studentId: string,
    rawSessionNumber: unknown
  ): SpckLmsWriteReceiptRecord | undefined {
    const sessionNumber = parseSpckSessionSlotStrict(
      rawSessionNumber,
      "spckLmsReceiptRepo.findOne"
    );
    const db = getDb();
    return db
      .prepare(
        `SELECT * FROM spck_lms_write_receipts WHERE classId = ? AND studentId = ? AND sessionNumber = ?`
      )
      .get(classId, studentId, sessionNumber) as SpckLmsWriteReceiptRecord | undefined;
  },

  findUnverified(
    classId: string,
    studentId: string,
    rawSessionNumber: unknown
  ): SpckLmsWriteReceiptRecord | undefined {
    const sessionNumber = parseSpckSessionSlotStrict(
      rawSessionNumber,
      "spckLmsReceiptRepo.findUnverified"
    );
    const db = getDb();
    // [LMS-2] Return ANY UNVERIFIED row (both known-ID and unknown-ID '' in-flight rows).
    return db
      .prepare(
        `SELECT * FROM spck_lms_write_receipts
         WHERE classId = ? AND studentId = ? AND sessionNumber = ?
           AND status = 'UNVERIFIED'`
      )
      .get(classId, studentId, sessionNumber) as SpckLmsWriteReceiptRecord | undefined;
  },

  updateErrorReason(
    classId: string,
    studentId: string,
    rawSessionNumber: unknown,
    errorReason: string | null
  ) {
    const sessionNumber = parseSpckSessionSlotStrict(
      rawSessionNumber,
      "spckLmsReceiptRepo.updateErrorReason"
    );
    const db = getDb();
    return db
      .prepare(
        `UPDATE spck_lms_write_receipts
         SET errorReason = ?, updatedAt = datetime('now', 'localtime')
         WHERE classId = ? AND studentId = ? AND sessionNumber = ? AND status = 'UNVERIFIED'`
      )
      .run(errorReason ? String(errorReason) : null, classId, studentId, sessionNumber);
  },

  markVerified(
    classId: string,
    studentId: string,
    rawSessionNumber: unknown,
    lmsWorkId?: string | null,
    options?: { expectedWorkId?: string | null }
  ) {
    const sessionNumber = parseSpckSessionSlotStrict(
      rawSessionNumber,
      "spckLmsReceiptRepo.markVerified"
    );
    const cleanWorkId = String(lmsWorkId || "").trim();
    const cleanExpectedWorkId = String(options?.expectedWorkId || "").trim();
    // [A05 defense-in-depth] NEVER mark a receipt VERIFIED without a real non-empty LMS work ID!
    if (!cleanWorkId) {
      return { changes: 0, lastInsertRowid: 0 };
    }
    if (cleanExpectedWorkId && cleanWorkId !== cleanExpectedWorkId) {
      return { changes: 0, lastInsertRowid: 0 };
    }
    const db = getDb();
    if (cleanExpectedWorkId) {
      return db
        .prepare(
          `UPDATE spck_lms_write_receipts
           SET status = 'VERIFIED',
               lmsWorkId = CASE WHEN ? != '' THEN ? ELSE lmsWorkId END,
               errorReason = NULL,
               updatedAt = datetime('now', 'localtime')
           WHERE classId = ? AND studentId = ? AND sessionNumber = ?
             AND (lmsWorkId = ? OR (status = 'UNVERIFIED' AND TRIM(COALESCE(lmsWorkId, '')) = ''))`
        )
        .run(cleanWorkId, cleanWorkId, classId, studentId, sessionNumber, cleanExpectedWorkId);
    }
    // [Finding #03 + LMS-2] Never silently overwrite a DIFFERENT non-empty UNVERIFIED lmsWorkId,
    // while allowing an unknown-ID ('') in-flight row to be reconciled to VERIFIED once proven!
    return db
      .prepare(
        `UPDATE spck_lms_write_receipts
         SET status = 'VERIFIED',
             lmsWorkId = CASE WHEN ? != '' THEN ? ELSE lmsWorkId END,
             errorReason = NULL,
             updatedAt = datetime('now', 'localtime')
         WHERE classId = ? AND studentId = ? AND sessionNumber = ?
           AND NOT (status = 'UNVERIFIED' AND TRIM(COALESCE(lmsWorkId, '')) != '' AND ? != '' AND lmsWorkId != ?)`
      )
      .run(
        cleanWorkId,
        cleanWorkId,
        classId,
        studentId,
        sessionNumber,
        cleanWorkId,
        cleanWorkId
      );
  },

  clearSession(
    classId: string,
    studentId: string,
    rawSessionNumber: unknown,
    options?: { preserveUnverified?: boolean }
  ) {
    const sessionNumber = parseSpckSessionSlotStrict(
      rawSessionNumber,
      "spckLmsReceiptRepo.clearSession"
    );
    const db = getDb();
    if (options?.preserveUnverified === true) {
      return db
        .prepare(
          `UPDATE spck_lms_write_receipts
           SET status = 'CLEARED',
               errorReason = NULL,
               updatedAt = datetime('now', 'localtime')
           WHERE classId = ? AND studentId = ? AND sessionNumber = ? AND status != 'UNVERIFIED'`
        )
        .run(classId, studentId, sessionNumber);
    }
    return db
      .prepare(
        `UPDATE spck_lms_write_receipts
         SET status = 'CLEARED',
             errorReason = NULL,
             updatedAt = datetime('now', 'localtime')
         WHERE classId = ? AND studentId = ? AND sessionNumber = ?`
      )
      .run(classId, studentId, sessionNumber);
  },

  clearClassSession(
    classId: string,
    rawSessionNumber: unknown,
    studentIds?: string[],
    options?: { preserveUnverified?: boolean }
  ) {
    const sessionNumber = parseSpckSessionSlotStrict(
      rawSessionNumber,
      "spckLmsReceiptRepo.clearClassSession"
    );
    const db = getDb();
    const guardSql = options?.preserveUnverified === true ? ` AND status != 'UNVERIFIED'` : "";
    const cleanIds = Array.isArray(studentIds)
      ? Array.from(new Set(studentIds.map((s) => String(s || "").trim()).filter(Boolean)))
      : [];
    if (cleanIds.length === 0) {
      return db
        .prepare(
          `UPDATE spck_lms_write_receipts
           SET status = 'CLEARED',
               errorReason = NULL,
               updatedAt = datetime('now', 'localtime')
           WHERE classId = ? AND sessionNumber = ?${guardSql}`
        )
        .run(classId, sessionNumber);
    }
    const placeholders = cleanIds.map(() => "?").join(", ");
    return db
      .prepare(
        `UPDATE spck_lms_write_receipts
         SET status = 'CLEARED',
             errorReason = NULL,
             updatedAt = datetime('now', 'localtime')
         WHERE classId = ? AND sessionNumber = ? AND studentId IN (${placeholders})${guardSql}`
      )
      .run(classId, sessionNumber, ...cleanIds);
  },

  findByClass(
    classId: string,
    rawSessionNumber?: unknown
  ): SpckLmsWriteReceiptRecord[] {
    const db = getDb();
    if (rawSessionNumber !== undefined && rawSessionNumber !== null) {
      const sessionNumber = parseSpckSessionSlotStrict(
        rawSessionNumber,
        "spckLmsReceiptRepo.findByClass"
      );
      return db
        .prepare(
          `SELECT * FROM spck_lms_write_receipts
           WHERE classId = ? AND sessionNumber = ?
           ORDER BY sessionNumber ASC, studentId ASC`
        )
        .all(classId, sessionNumber) as SpckLmsWriteReceiptRecord[];
    }
    return db
      .prepare(
        `SELECT * FROM spck_lms_write_receipts
         WHERE classId = ?
         ORDER BY sessionNumber ASC, studentId ASC`
      )
      .all(classId) as SpckLmsWriteReceiptRecord[];
  },
};

function resolveSpckStudentNamesByIds(
  db: Database.Database,
  classId: string,
  studentIds: string[]
): string[] {
  return studentIds.map((sid) => {
    const row = db
      .prepare(`SELECT fullName FROM students WHERE classId = ? AND studentId = ?`)
      .get(classId, sid) as { fullName?: string } | undefined;
    const name = String(row?.fullName || "").trim();
    if (name) return name;
    const fallback = db
      .prepare(`SELECT fullName FROM students WHERE studentId = ? LIMIT 1`)
      .get(sid) as { fullName?: string } | undefined;
    return String(fallback?.fullName || "").trim() || sid;
  });
}

/**
 * Resolves all students that own `folderPath` at `sessionNumber` in `classId`:
 * - Any student owning `folderPath` in `spck_session_submissions` at `sessionNumber`
 * - Plus pure-legacy `spck_uploads`-only owners (0 matching session rows in any session)
 *   or owners who also own `sessionNumber` (excludes strictly cross-session mirrors!).
 */
export function findSpckFolderOwnersAtSession(
  classId: string,
  rawSessionNumber: unknown,
  folderPath: string | null | undefined
): string[] {
  const folderKey = normalizeSpckFolderKey(folderPath);
  if (!classId || !folderKey) return [];
  const stageInfo = getSpckStageInfo(
    rawSessionNumber,
    "findSpckFolderOwnersAtSession"
  );
  const db = getDb();

  const uploadOwners = db
    .prepare(
      `SELECT studentId, localFolderPath
       FROM spck_uploads
       WHERE classId = ? AND TRIM(COALESCE(localFolderPath, '')) != ''`
    )
    .all(classId) as Array<{ studentId: string; localFolderPath: string }>;

  const allClassSessionFolderRows = db
    .prepare(
      `SELECT studentId, sessionNumber, localFolderPath
       FROM spck_session_submissions
       WHERE classId = ? AND TRIM(COALESCE(localFolderPath, '')) != ''`
    )
    .all(classId) as Array<{
    studentId: string;
    sessionNumber: number;
    localFolderPath: string;
  }>;

  const rawKeyCache = new Map<string, string>();
  const getNormKey = (raw: string): string => {
    const trimmed = String(raw || "").trim();
    if (!trimmed) return "";
    let cached = rawKeyCache.get(trimmed);
    if (cached === undefined) {
      cached = normalizeSpckFolderKey(trimmed);
      rawKeyCache.set(trimmed, cached);
    }
    return cached;
  };

  const targetSessionFolderOwners = new Set<string>();
  const otherSessionFolderOwners = new Set<string>();
  for (const s of allClassSessionFolderRows) {
    if (getNormKey(s.localFolderPath) !== folderKey) {
      continue;
    }
    if (Number(s.sessionNumber) === stageInfo.sessionNumber) {
      targetSessionFolderOwners.add(s.studentId);
    } else {
      otherSessionFolderOwners.add(s.studentId);
    }
  }

  const allOwnerSet = new Set<string>(targetSessionFolderOwners);
  for (const u of uploadOwners) {
    if (getNormKey(u.localFolderPath) !== folderKey) {
      continue;
    }
    const isStrictlyOtherSessionMirror =
      otherSessionFolderOwners.has(u.studentId) &&
      !targetSessionFolderOwners.has(u.studentId);
    if (isStrictlyOtherSessionMirror) {
      continue;
    }
    allOwnerSet.add(u.studentId);
  }

  return Array.from(allOwnerSet).sort();
}

export function findAllOtherSpckFolderOwnersInClass(
  classId: string,
  studentId: string,
  folderPath: string | null | undefined
): string[] {
  const folderKey = normalizeSpckFolderKey(folderPath);
  if (!classId || !folderKey) return [];
  const db = getDb();
  const rawKeyCache = new Map<string, string>();
  const getNormKey = (raw: string): string => {
    const trimmed = String(raw || "").trim();
    if (!trimmed) return "";
    let cached = rawKeyCache.get(trimmed);
    if (cached === undefined) {
      cached = normalizeSpckFolderKey(trimmed);
      rawKeyCache.set(trimmed, cached);
    }
    return cached;
  };
  const ownerSet = new Set<string>();
  const uploadRows = db
    .prepare(
      `SELECT studentId, localFolderPath
       FROM spck_uploads
       WHERE classId = ? AND studentId != ? AND TRIM(COALESCE(localFolderPath, '')) != ''`
    )
    .all(classId, studentId) as Array<{ studentId: string; localFolderPath: string }>;
  for (const r of uploadRows) {
    if (getNormKey(r.localFolderPath) === folderKey) ownerSet.add(r.studentId);
  }
  const sessionRows = db
    .prepare(
      `SELECT studentId, localFolderPath
       FROM spck_session_submissions
       WHERE classId = ? AND studentId != ? AND TRIM(COALESCE(localFolderPath, '')) != ''`
    )
    .all(classId, studentId) as Array<{ studentId: string; localFolderPath: string }>;
  for (const r of sessionRows) {
    if (getNormKey(r.localFolderPath) === folderKey) ownerSet.add(r.studentId);
  }
  return Array.from(ownerSet).sort();
}

export function isSharedFolderOwnedByOtherInSession(
  classId: string,
  studentId: string,
  rawSessionNumber: unknown,
  folderPath: string | null | undefined
): boolean {
  const folderKey = normalizeSpckFolderKey(folderPath);
  if (!classId || !folderKey) return false;
  const owners = findSpckFolderOwnersAtSession(
    classId,
    rawSessionNumber,
    folderPath
  );
  return owners.some((ownerId) => ownerId !== studentId);
}

export const spckSessionRepo = {
  findOne(
    classId: string,
    studentId: string,
    rawSessionNumber: unknown
  ): SpckSessionSubmissionRecord | undefined {
    const sessionNumber = parseSpckSessionSlotStrict(rawSessionNumber, "spckSessionRepo.findOne");
    const db = getDb();
    return db
      .prepare(
        `SELECT * FROM spck_session_submissions WHERE classId = ? AND studentId = ? AND sessionNumber = ?`
      )
      .get(classId, studentId, sessionNumber) as SpckSessionSubmissionRecord | undefined;
  },

  findByStudent(
    classId: string,
    studentId: string
  ): Partial<Record<"12" | "13" | "14", SpckSessionSubmissionRecord>> {
    const db = getDb();
    const rows = db
      .prepare(
        `SELECT * FROM spck_session_submissions WHERE classId = ? AND studentId = ? ORDER BY sessionNumber ASC`
      )
      .all(classId, studentId) as SpckSessionSubmissionRecord[];
    const map: Partial<Record<"12" | "13" | "14", SpckSessionSubmissionRecord>> = {};
    for (const r of rows) {
      if (r.sessionNumber === 12 || r.sessionNumber === 13 || r.sessionNumber === 14) {
        map[String(r.sessionNumber) as "12" | "13" | "14"] = r;
      }
    }
    return map;
  },

  updateDriveUploadMeta(
    classId: string,
    studentId: string,
    rawSessionNumber: unknown,
    driveUploadMetaJson: string
  ): SpckSessionSubmissionRecord {
    const stageInfo = getSpckStageInfo(
      rawSessionNumber,
      "spckSessionRepo.updateDriveUploadMeta"
    );
    const db = getDb();
    const safeJson =
      typeof driveUploadMetaJson === "string" && driveUploadMetaJson.trim().length > 0
        ? driveUploadMetaJson
        : "{}";
    return runImmediateTransaction(db, () => {
      this.getOrInitSessionDraft(classId, studentId, stageInfo.sessionNumber);
      db.prepare(
        `UPDATE spck_session_submissions
         SET driveUploadMetaJson = ?,
             updatedAt = datetime('now', 'localtime')
         WHERE classId = ? AND studentId = ? AND sessionNumber = ?`
      ).run(safeJson, classId, studentId, stageInfo.sessionNumber);
      return this.findOne(classId, studentId, stageInfo.sessionNumber)!;
    });
  },

  peekOrBuildSessionDraftReadOnly(
    classId: string,
    studentId: string,
    rawSessionNumber: unknown,
    fallbackStudentName?: string | null
  ): SpckSessionSubmissionRecord {
    const stageInfo = getSpckStageInfo(
      rawSessionNumber,
      "spckSessionRepo.peekOrBuildSessionDraftReadOnly"
    );
    const existing = this.findOne(classId, studentId, stageInfo.sessionNumber);
    if (existing) {
      return existing;
    }

    const db = getDb();
    const shared = spckUploadRepo.findOne(classId, studentId);
    const student =
      fallbackStudentName ||
      (
        db
          .prepare(`SELECT fullName FROM students WHERE classId = ? AND studentId = ?`)
          .get(classId, studentId) as { fullName?: string } | undefined
      )?.fullName ||
      "";

    // Only reuse shared.teacherComment if no session rows exist at all and shared.teacherComment was already saved before v2.7.0
    const existingSessionsBySlot = this.findByStudent(classId, studentId);
    const existingSessionNumbers = Object.keys(existingSessionsBySlot)
      .map((k) => Number(k))
      .filter((n) => Number.isFinite(n));
    const anyExistingSessions = existingSessionNumbers.length > 0;
    const priorSessionNumbers = existingSessionNumbers
      .filter((n) => n < stageInfo.sessionNumber)
      .sort((a, b) => b - a);
    const laterSessionNumbers = existingSessionNumbers.filter(
      (n) => n > stageInfo.sessionNumber
    );

    // [P1-R1] Only inherit resources forward (12 -> 13 -> 14) or for pure legacy students
    // with 0 existing session rows. NEVER clone backwards from a later session (e.g. S14 -> S12).
    // When both prior and later sessions exist (e.g. S12 & S14 while initializing S13), inherit
    // strictly from the latest prior session row rather than `shared` (which may mirror S14).
    const canInheritResources = !anyExistingSessions || priorSessionNumbers.length > 0;
    const latestPriorRow =
      priorSessionNumbers.length > 0
        ? existingSessionsBySlot[String(priorSessionNumbers[0]) as "12" | "13" | "14"]
        : undefined;
    const inheritanceSource = !canInheritResources
      ? undefined
      : anyExistingSessions && laterSessionNumbers.length > 0 && latestPriorRow
        ? latestPriorRow
        : shared || latestPriorRow;

    const candidateFolderPath = inheritanceSource?.localFolderPath || "";
    const candidateFolderKey = normalizeSpckFolderKey(candidateFolderPath);

    // Even when inheriting forward or from legacy `shared`, never create a ghost duplicate owner
    // if ANOTHER student already owns this folder at `stageInfo.sessionNumber` in `spck_session_submissions`.
    let folderOwnedByOtherAtSession = false;
    if (candidateFolderKey) {
      const sameSessionRows = db
        .prepare(
          `SELECT studentId, localFolderPath
           FROM spck_session_submissions
           WHERE classId = ? AND sessionNumber = ? AND studentId != ? AND TRIM(COALESCE(localFolderPath, '')) != ''`
        )
        .all(classId, stageInfo.sessionNumber, studentId) as Array<{
        studentId: string;
        localFolderPath: string;
      }>;
      folderOwnedByOtherAtSession = sameSessionRows.some(
        (row) => normalizeSpckFolderKey(row.localFolderPath) === candidateFolderKey
      );
    }

    const shouldInherit = Boolean(inheritanceSource) && !folderOwnedByOtherAtSession;

    const baseTitle = shouldInherit
      ? stripSpckSessionSuffix(
          (inheritanceSource && "baseProjectTitle" in inheritanceSource
            ? inheritanceSource.baseProjectTitle
            : "") ||
            inheritanceSource?.projectTitle ||
            ""
        )
      : "";
    const formattedTitle = formatSpckSessionTitle(
      baseTitle,
      stageInfo.sessionNumber,
      student
    );

    const folderPath = shouldInherit ? candidateFolderPath : "";
    const isConfirmed = shouldInherit ? (inheritanceSource?.isConfirmedByTeacher ?? 0) : 0;
    const thumbPath = shouldInherit ? (inheritanceSource?.thumbnailPath || "") : "";
    const screensJson = shouldInherit ? (inheritanceSource?.screenshotsJson || "[]") : "[]";
    const attachJson = shouldInherit ? (inheritanceSource?.attachmentsJson || "[]") : "[]";
    const ytJson = shouldInherit ? (inheritanceSource?.youtubeUrlsJson || "[]") : "[]";
    const linksJson = shouldInherit ? (inheritanceSource?.relatedLinksJson || "[]") : "[]";

    const initialComment =
      !anyExistingSessions && !folderOwnedByOtherAtSession && shared?.teacherComment
        ? shared.teacherComment
        : "";

    // Inherit Quick Tags from the most recent prior SPCK session (13 inherits from 12; 14 inherits from 13 or 12)
    let inheritedQuickTagsJson = "[]";
    if (stageInfo.sessionNumber === 13 || stageInfo.sessionNumber === 14) {
      const candidatePriorSlots: Array<"13" | "12"> =
        stageInfo.sessionNumber === 14 ? ["13", "12"] : ["12"];
      for (const priorKey of candidatePriorSlots) {
        const priorRow = existingSessionsBySlot[priorKey];
        const parsedTags = parseSpckPathArraySafe(priorRow?.quickTagsJson);
        if (parsedTags.length > 0) {
          inheritedQuickTagsJson = JSON.stringify(parsedTags);
          break;
        }
      }
    }

    return {
      classId,
      studentId,
      sessionNumber: stageInfo.sessionNumber,
      stageNumber: stageInfo.stageNumber,
      localFolderPath: folderPath,
      isConfirmedByTeacher: isConfirmed,
      projectTitle: formattedTitle,
      thumbnailPath: thumbPath,
      screenshotsJson: screensJson,
      attachmentsJson: attachJson,
      youtubeUrlsJson: ytJson,
      relatedLinksJson: linksJson,
      teacherComment: initialComment,
      teacherNote: "",
      quickTagsJson: inheritedQuickTagsJson,
      draftVersion: 1,
      isDraftInitialized: 1,
      draftStatus: initialComment ? "WAITING_APPROVAL" : "DRAFT",
      approvedContentHash: "",
      approvedSnapshotJson: "{}",
      approvedAt: null,
      lastAttemptStatus: null,
      lastAttemptHash: "",
      lastAttemptAt: null,
      lastErrorMessage: null,
      lastVerifiedHash: "",
      lastVerifiedAt: null,
      lastVerifiedLmsWorkId: null,
      lastVerifiedSnapshotJson: "{}",
      missingLegacySnapshot: 0,
      driveUploadMetaJson: "{}",
    };
  },

  getOrInitSessionDraft(
    classId: string,
    studentId: string,
    rawSessionNumber: unknown,
    fallbackStudentName?: string | null
  ): SpckSessionSubmissionRecord {
    const stageInfo = getSpckStageInfo(rawSessionNumber, "spckSessionRepo.getOrInitSessionDraft");
    const existing = this.findOne(classId, studentId, stageInfo.sessionNumber);
    if (existing) {
      return existing;
    }

    const db = getDb();
    const initialDraft = this.peekOrBuildSessionDraftReadOnly(
      classId,
      studentId,
      stageInfo.sessionNumber,
      fallbackStudentName
    );

    db.prepare(
      `INSERT INTO spck_session_submissions (
        classId, studentId, sessionNumber, stageNumber, localFolderPath,
        isConfirmedByTeacher, projectTitle, thumbnailPath, screenshotsJson,
        attachmentsJson, youtubeUrlsJson, relatedLinksJson, teacherComment,
        teacherNote, quickTagsJson, draftVersion, isDraftInitialized,
        draftStatus, approvedContentHash, approvedSnapshotJson, approvedAt,
        lastAttemptStatus, lastAttemptHash, lastAttemptAt, lastErrorMessage,
        lastVerifiedHash, lastVerifiedAt, lastVerifiedLmsWorkId,
        lastVerifiedSnapshotJson, missingLegacySnapshot, updatedAt
      ) VALUES (
        ?, ?, ?, ?, ?,
        ?, ?, ?, ?,
        ?, ?, ?, ?,
        '', ?, 1, 1,
        ?, '', '{}', NULL,
        NULL, '', NULL, NULL,
        '', NULL, NULL,
        '{}', 0, datetime('now', 'localtime')
      )
      ON CONFLICT(classId, studentId, sessionNumber) DO NOTHING`
    ).run(
      classId,
      studentId,
      stageInfo.sessionNumber,
      stageInfo.stageNumber,
      initialDraft.localFolderPath,
      initialDraft.isConfirmedByTeacher,
      initialDraft.projectTitle,
      initialDraft.thumbnailPath,
      initialDraft.screenshotsJson,
      initialDraft.attachmentsJson,
      initialDraft.youtubeUrlsJson,
      initialDraft.relatedLinksJson,
      initialDraft.teacherComment,
      initialDraft.quickTagsJson,
      initialDraft.draftStatus
    );

    return this.findOne(classId, studentId, stageInfo.sessionNumber)!;
  },

  hasNewerSharedResources(
    shared: SpckUploadRecord | undefined,
    sessionRow: SpckSessionSubmissionRecord | undefined,
    options?: { isOwnedByOther?: boolean | (() => boolean) }
  ): boolean {
    if (!shared || !sessionRow) return false;
    const rawSharedFolder = String(shared.localFolderPath || "").trim();
    const rawSessionFolder = String(sessionRow.localFolderPath || "").trim();
    const folderDiffers =
      rawSharedFolder !== rawSessionFolder &&
      normalizeSpckFolderKey(rawSharedFolder) !== normalizeSpckFolderKey(rawSessionFolder);
    const hasDiff = folderDiffers
      ? Boolean(rawSharedFolder)
      : (shared.thumbnailPath || "") !== (sessionRow.thumbnailPath || "") ||
        (shared.screenshotsJson || "[]") !== (sessionRow.screenshotsJson || "[]") ||
        (shared.attachmentsJson || "[]") !== (sessionRow.attachmentsJson || "[]") ||
        (shared.youtubeUrlsJson || "[]") !== (sessionRow.youtubeUrlsJson || "[]") ||
        (shared.relatedLinksJson || "[]") !== (sessionRow.relatedLinksJson || "[]");
    if (!hasDiff) return false;
    if (options?.isOwnedByOther !== undefined) {
      const owned =
        typeof options.isOwnedByOther === "function"
          ? options.isOwnedByOther()
          : options.isOwnedByOther;
      return !owned;
    }
    if (
      rawSharedFolder &&
      sessionRow.classId &&
      sessionRow.studentId &&
      isValidSpckSessionSlot(sessionRow.sessionNumber) &&
      isSharedFolderOwnedByOtherInSession(
        sessionRow.classId,
        sessionRow.studentId,
        sessionRow.sessionNumber,
        rawSharedFolder
      )
    ) {
      return false;
    }
    return true;
  },

  syncLatestSharedResourcesToSessionDraft(
    classId: string,
    studentId: string,
    rawSessionNumber: unknown,
    expectedVersion?: number
  ): {
    success: boolean;
    conflict?: boolean;
    conflictReason?: "STALE_CONFLICT" | "FOLDER_CONFLICT" | "MULTI_OWNER_FOLDER_CONFLICT";
    conflictingStudentIds?: string[];
    conflictingStudentNames?: string[];
    currentVersion?: number;
    record: SpckSessionSubmissionRecord;
  } {
    const stageInfo = getSpckStageInfo(
      rawSessionNumber,
      "spckSessionRepo.syncLatestSharedResourcesToSessionDraft"
    );
    const db = getDb();

    return runImmediateTransaction(db, () => {
      const existingRow = this.findOne(classId, studentId, stageInfo.sessionNumber);
      const currentVersion = existingRow?.draftVersion ?? 1;

      const buildReadOnlyFallbackRecord = (): SpckSessionSubmissionRecord =>
        existingRow || {
          classId,
          studentId,
          sessionNumber: stageInfo.sessionNumber,
          stageNumber: stageInfo.stageNumber,
          localFolderPath: "",
          isConfirmedByTeacher: 0,
          projectTitle: "",
          thumbnailPath: "",
          screenshotsJson: "[]",
          attachmentsJson: "[]",
          youtubeUrlsJson: "[]",
          relatedLinksJson: "[]",
          teacherComment: "",
          teacherNote: "",
          quickTagsJson: "[]",
          draftVersion: currentVersion,
          isDraftInitialized: 0,
          draftStatus: "DRAFT",
          approvedContentHash: "",
          approvedSnapshotJson: "{}",
          approvedAt: null,
          lastAttemptStatus: null,
          lastAttemptHash: "",
          lastAttemptAt: null,
          lastErrorMessage: null,
          lastVerifiedHash: "",
          lastVerifiedAt: null,
          lastVerifiedLmsWorkId: null,
          lastVerifiedSnapshotJson: "{}",
          missingLegacySnapshot: 0,
          driveUploadMetaJson: "{}",
        };

      if (
        expectedVersion !== undefined &&
        Number.isFinite(expectedVersion) &&
        Math.floor(Number(expectedVersion)) !== currentVersion
      ) {
        return {
          success: false,
          conflict: true,
          conflictReason: "STALE_CONFLICT" as const,
          currentVersion,
          record: buildReadOnlyFallbackRecord(),
        };
      }

      const shared = spckUploadRepo.findOne(classId, studentId);
      if (!shared) {
        const ensured =
          existingRow || this.getOrInitSessionDraft(classId, studentId, stageInfo.sessionNumber);
        return { success: true, currentVersion: ensured.draftVersion, record: ensured };
      }

      // [R1] Guard target-session folder ownership atomically inside BEGIN IMMEDIATE BEFORE any write!
      const candidateFolderPath = shared.localFolderPath ?? existingRow?.localFolderPath ?? "";
      const candidateFolderKey = normalizeSpckFolderKey(candidateFolderPath);
      if (candidateFolderKey) {
        const allOwners = findSpckFolderOwnersAtSession(
          classId,
          stageInfo.sessionNumber,
          candidateFolderPath
        );
        const otherOwners = allOwners.filter((id) => id !== studentId);
        if (allOwners.length >= 2 || otherOwners.length >= 1) {
          const conflictingStudentIds = allOwners.length >= 2 ? allOwners : otherOwners;
          const conflictingStudentNames = resolveSpckStudentNamesByIds(
            db,
            classId,
            conflictingStudentIds
          );
          return {
            success: false,
            conflict: true,
            conflictReason:
              allOwners.length >= 2
                ? ("MULTI_OWNER_FOLDER_CONFLICT" as const)
                : ("FOLDER_CONFLICT" as const),
            conflictingStudentIds,
            conflictingStudentNames,
            currentVersion,
            record: buildReadOnlyFallbackRecord(),
          };
        }
      }

      const current =
        existingRow || this.getOrInitSessionDraft(classId, studentId, stageInfo.sessionNumber);
      const stu = studentRepo.findOne(classId, studentId);
      const currentStripped = stripSpckSessionSuffix(current.projectTitle);
      const sharedStripped = stripSpckSessionSuffix(
        shared.baseProjectTitle || shared.projectTitle
      );
      const baseTitle =
        currentStripped &&
        (!sharedStripped || !isDefaultSpckProductTitle(current.projectTitle, stu?.fullName || ""))
          ? currentStripped
          : sharedStripped || currentStripped;
      const nextTitle = formatSpckSessionTitle(
        baseTitle,
        stageInfo.sessionNumber,
        stu?.fullName || undefined
      );

      const saved = this.saveSessionDraft({
        classId,
        studentId,
        sessionNumber: stageInfo.sessionNumber,
        expectedVersion:
          expectedVersion !== undefined && Number.isFinite(expectedVersion)
            ? Math.floor(Number(expectedVersion))
            : current.draftVersion,
        localFolderPath: shared.localFolderPath ?? current.localFolderPath,
        isConfirmedByTeacher: shared.isConfirmedByTeacher ?? current.isConfirmedByTeacher,
        projectTitle: nextTitle,
        thumbnailPath: shared.thumbnailPath ?? current.thumbnailPath,
        screenshotsJson: shared.screenshotsJson ?? current.screenshotsJson,
        attachmentsJson: shared.attachmentsJson ?? current.attachmentsJson,
        youtubeUrlsJson: shared.youtubeUrlsJson ?? current.youtubeUrlsJson,
        relatedLinksJson: shared.relatedLinksJson ?? current.relatedLinksJson,
        teacherComment: current.teacherComment,
        teacherNote: current.teacherNote,
        quickTagsJson: current.quickTagsJson,
        updateSharedPool: false,
      });
      if (saved.conflict) {
        return {
          ...saved,
          conflictReason: "STALE_CONFLICT" as const,
        };
      }
      return saved;
    });
  },

  saveSessionDraft(params: {
    classId: string;
    studentId: string;
    sessionNumber: unknown;
    expectedVersion?: number;
    expectedStatus?: string;
    expectedApprovedHash?: string;
    expectedLastVerifiedAt?: string | null;
    requireExplicitOverwriteForLocked?: boolean;
    allowOverwriteVerified?: boolean;
    localFolderPath?: string;
    isConfirmedByTeacher?: number;
    projectTitle?: string;
    thumbnailPath?: string;
    screenshotsJson?: string;
    attachmentsJson?: string;
    youtubeUrlsJson?: string;
    relatedLinksJson?: string;
    teacherComment?: string;
    teacherNote?: string;
    quickTagsJson?: string;
    draftStatus?: SpckSessionSubmissionRecord["draftStatus"];
    driveUploadMetaJson?: string;
    updateSharedPool?: boolean;
  }): {
    success: boolean;
    conflict?: boolean;
    currentVersion?: number;
    record: SpckSessionSubmissionRecord;
  } {
    const stageInfo = getSpckStageInfo(params.sessionNumber, "spckSessionRepo.saveSessionDraft");
    const db = getDb();

    return runImmediateTransaction(db, () => {
      const current = this.getOrInitSessionDraft(
        params.classId,
        params.studentId,
        stageInfo.sessionNumber
      );

      if (
        (params.expectedVersion !== undefined &&
          Number.isFinite(params.expectedVersion) &&
          Number(params.expectedVersion) !== current.draftVersion) ||
        (params.expectedStatus !== undefined && current.draftStatus !== params.expectedStatus) ||
        (params.expectedApprovedHash !== undefined &&
          (current.approvedContentHash ?? "") !== params.expectedApprovedHash) ||
        (params.expectedLastVerifiedAt !== undefined &&
          (current.lastVerifiedAt ?? null) !== params.expectedLastVerifiedAt) ||
        (params.requireExplicitOverwriteForLocked &&
          (current.draftStatus === "SAVING" ||
            ((current.draftStatus === "APPROVED" || current.draftStatus === "VERIFIED") &&
              params.allowOverwriteVerified !== true)))
      ) {
        return {
          success: false,
          conflict: true,
          currentVersion: current.draftVersion,
          record: current,
        };
      }

      const nextFolder =
        params.localFolderPath !== undefined ? params.localFolderPath : current.localFolderPath;
      const nextConfirmed =
        params.isConfirmedByTeacher !== undefined
          ? params.isConfirmedByTeacher
          : current.isConfirmedByTeacher;

      const studentRow = db
        .prepare(`SELECT fullName FROM students WHERE classId = ? AND studentId = ?`)
        .get(params.classId, params.studentId) as { fullName?: string } | undefined;

      const rawTitleInput =
        params.projectTitle !== undefined ? params.projectTitle : current.projectTitle;
      const nextTitle = formatSpckSessionTitle(
        rawTitleInput,
        stageInfo.sessionNumber,
        studentRow?.fullName
      );
      const nextBaseTitle = stripSpckSessionSuffix(nextTitle);

      const nextThumb =
        params.thumbnailPath !== undefined ? params.thumbnailPath : current.thumbnailPath;
      const nextScreens =
        params.screenshotsJson !== undefined ? params.screenshotsJson : current.screenshotsJson;
      const nextAttach =
        params.attachmentsJson !== undefined ? params.attachmentsJson : current.attachmentsJson;
      const nextYt =
        params.youtubeUrlsJson !== undefined ? params.youtubeUrlsJson : current.youtubeUrlsJson;
      const nextLinks =
        params.relatedLinksJson !== undefined ? params.relatedLinksJson : current.relatedLinksJson;
      const nextComment =
        params.teacherComment !== undefined ? params.teacherComment : current.teacherComment;
      const nextNote =
        params.teacherNote !== undefined ? params.teacherNote : current.teacherNote;
      const nextTags =
        params.quickTagsJson !== undefined ? params.quickTagsJson : current.quickTagsJson;
      const nextDriveUploadMetaJson =
        params.driveUploadMetaJson !== undefined
          ? params.driveUploadMetaJson
          : (current.driveUploadMetaJson ?? "{}");

      const candidateHash = computeSpckSessionContentHash(
        {
          classId: params.classId,
          studentId: params.studentId,
          localFolderPath: nextFolder,
          isConfirmedByTeacher: nextConfirmed,
          projectTitle: nextTitle,
          thumbnailPath: nextThumb,
          screenshotsJson: nextScreens,
          attachmentsJson: nextAttach,
          youtubeUrlsJson: nextYt,
          relatedLinksJson: nextLinks,
          teacherComment: nextComment,
        },
        stageInfo.sessionNumber
      );

      const candidateLegacyHash = computeSpckContentHash({
        classId: params.classId,
        studentId: params.studentId,
        localFolderPath: nextFolder,
        isConfirmedByTeacher: nextConfirmed,
        projectTitle: nextTitle,
        thumbnailPath: nextThumb,
        screenshotsJson: nextScreens,
        attachmentsJson: nextAttach,
        youtubeUrlsJson: nextYt,
        relatedLinksJson: nextLinks,
        teacherComment: nextComment,
      });

      const contentChangedFromApproved =
        Boolean(current.approvedContentHash) &&
        current.approvedContentHash !== candidateHash &&
        current.approvedContentHash !== candidateLegacyHash;
      const verifiedByteDrift =
        current.draftStatus === "VERIFIED" &&
        ((Boolean(current.lastVerifiedHash) &&
          current.lastVerifiedHash !== candidateHash &&
          current.lastVerifiedHash !== candidateLegacyHash) ||
          checkSpckSnapshotFileDrift(parseSpckSubmissionSnapshot(current.lastVerifiedSnapshotJson))
            .hasFileDrift);
      const approvedByteDrift =
        current.draftStatus === "APPROVED" &&
        checkSpckSnapshotFileDrift(parseSpckSubmissionSnapshot(current.approvedSnapshotJson))
          .hasFileDrift;
      const effectiveByteDrift = verifiedByteDrift || approvedByteDrift;
      const contentChangedFromCurrent =
        normalizeSpckFolderKey(nextFolder) !== normalizeSpckFolderKey(current.localFolderPath) ||
        nextConfirmed !== current.isConfirmedByTeacher ||
        nextTitle !== current.projectTitle ||
        nextThumb !== current.thumbnailPath ||
        nextScreens !== current.screenshotsJson ||
        nextAttach !== current.attachmentsJson ||
        nextYt !== current.youtubeUrlsJson ||
        nextLinks !== current.relatedLinksJson ||
        nextComment !== current.teacherComment ||
        nextNote !== current.teacherNote ||
        nextTags !== current.quickTagsJson;

      let nextDraftStatus = params.draftStatus || current.draftStatus || "WAITING_APPROVAL";
      let nextApprovedHash = current.approvedContentHash || "";
      let nextApprovedSnapshot = current.approvedSnapshotJson || "{}";
      let nextApprovedAt = current.approvedAt || null;

      if (contentChangedFromApproved || contentChangedFromCurrent || effectiveByteDrift) {
        if (nextApprovedHash && (contentChangedFromApproved || effectiveByteDrift)) {
          nextDraftStatus = "WAITING_APPROVAL";
          nextApprovedHash = "";
          nextApprovedSnapshot = "{}";
          nextApprovedAt = null;
        } else if (
          nextDraftStatus === "VERIFIED" ||
          nextDraftStatus === "APPROVED" ||
          nextDraftStatus === "PENDING_VERIFICATION"
        ) {
          nextDraftStatus = "WAITING_APPROVAL";
        } else if (nextDraftStatus === "DRAFT" && nextComment.trim()) {
          nextDraftStatus = "WAITING_APPROVAL";
        }
      }

      if (
        nextDraftStatus !== "APPROVED" &&
        nextDraftStatus !== "VERIFIED" &&
        nextDraftStatus !== "SAVING" &&
        nextDraftStatus !== "PENDING_VERIFICATION"
      ) {
        nextApprovedHash = "";
        nextApprovedSnapshot = "{}";
        nextApprovedAt = null;
      }

      const statusDemotedFromApprovedOrVerified =
        (current.draftStatus === "VERIFIED" ||
          current.draftStatus === "APPROVED" ||
          current.draftStatus === "PENDING_VERIFICATION") &&
        nextDraftStatus !== "VERIFIED" &&
        nextDraftStatus !== "APPROVED" &&
        nextDraftStatus !== "PENDING_VERIFICATION";

      const nextVersion =
        contentChangedFromCurrent ||
        contentChangedFromApproved ||
        effectiveByteDrift ||
        statusDemotedFromApprovedOrVerified
          ? current.draftVersion + 1
          : current.draftVersion;

      const updateRes = db.prepare(
        `UPDATE spck_session_submissions
         SET stageNumber = ?,
             localFolderPath = ?,
             isConfirmedByTeacher = ?,
             projectTitle = ?,
             thumbnailPath = ?,
             screenshotsJson = ?,
             attachmentsJson = ?,
             youtubeUrlsJson = ?,
             relatedLinksJson = ?,
             teacherComment = ?,
             teacherNote = ?,
             quickTagsJson = ?,
             driveUploadMetaJson = ?,
             draftVersion = ?,
             isDraftInitialized = 1,
             draftStatus = ?,
             approvedContentHash = ?,
             approvedSnapshotJson = ?,
             approvedAt = ?,
             updatedAt = datetime('now', 'localtime')
         WHERE classId = ? AND studentId = ? AND sessionNumber = ?
           AND draftVersion = ?
           AND draftStatus = ?
           AND COALESCE(approvedContentHash, '') = ?`
      ).run(
        stageInfo.stageNumber,
        nextFolder,
        nextConfirmed,
        nextTitle,
        nextThumb,
        nextScreens,
        nextAttach,
        nextYt,
        nextLinks,
        nextComment,
        nextNote,
        nextTags,
        nextDriveUploadMetaJson,
        nextVersion,
        nextDraftStatus,
        nextApprovedHash,
        nextApprovedSnapshot,
        nextApprovedAt,
        params.classId,
        params.studentId,
        stageInfo.sessionNumber,
        current.draftVersion,
        current.draftStatus,
        current.approvedContentHash ?? ""
      );

      if (updateRes.changes !== 1) {
        const fresh =
          this.findOne(params.classId, params.studentId, stageInfo.sessionNumber) || current;
        return {
          success: false,
          conflict: true,
          currentVersion: fresh.draftVersion,
          record: fresh,
        };
      }

      if (params.updateSharedPool !== false) {
        const shared = spckUploadRepo.findOne(params.classId, params.studentId);
        const existingSharedFolder = String(shared?.localFolderPath || "").trim();
        const nextFolderTrimmed = String(nextFolder || "").trim();
        const allStudentSessions = this.findByStudent(params.classId, params.studentId);
        const otherSessionNumbersWithFolder = ([12, 13, 14] as const).filter((sn) => {
          if (sn === stageInfo.sessionNumber) return false;
          const sr = allStudentSessions[String(sn) as "12" | "13" | "14"];
          return Boolean(sr && String(sr.localFolderPath || "").trim());
        });
        const hasLaterSessionWithFolder = otherSessionNumbersWithFolder.some(
          (sn) => sn > stageInfo.sessionNumber
        );
        const hasOtherSessionOwningExistingShared =
          Boolean(existingSharedFolder) &&
          otherSessionNumbersWithFolder.some((sn) => {
            const sr = allStudentSessions[String(sn) as "12" | "13" | "14"];
            return (
              normalizeSpckFolderKey(sr?.localFolderPath) ===
              normalizeSpckFolderKey(existingSharedFolder)
            );
          });

        // [Audit v3.9.33 G13] Never wipe spck_uploads.localFolderPath or shared resources belonging
        // to another/later session when saving an empty-folder session draft where either
        // `params.localFolderPath` was omitted OR another/later session still holds a non-empty folder.
        // Explicit clearing (`params.localFolderPath === ""`) when no other session owns that folder (B4)
        // continues to clear spck_uploads cleanly.
        const preserveExistingSharedPool =
          !nextFolderTrimmed &&
          Boolean(existingSharedFolder) &&
          (params.localFolderPath === undefined ||
            hasLaterSessionWithFolder ||
            hasOtherSessionOwningExistingShared);

        if (preserveExistingSharedPool) {
          if (!nextApprovedHash) {
            db.prepare(
              `UPDATE spck_uploads
               SET contentHash = '',
                   approvedSessionNumber = NULL,
                   verifiedAt = CASE WHEN status IN ('APPROVED', 'VERIFIED') THEN NULL ELSE verifiedAt END,
                   status = CASE WHEN status IN ('APPROVED', 'VERIFIED') THEN 'WAITING_APPROVAL' ELSE status END
               WHERE classId = ? AND studentId = ? AND approvedSessionNumber = ?`
            ).run(params.classId, params.studentId, stageInfo.sessionNumber);
          }
        } else {
          const sharedThumb =
            params.thumbnailPath !== undefined
              ? nextThumb
              : shared?.thumbnailPath || nextThumb;
          const sharedScreens =
            params.screenshotsJson !== undefined
              ? nextScreens
              : shared?.screenshotsJson || nextScreens;
          const sharedAttach =
            params.attachmentsJson !== undefined
              ? nextAttach
              : shared?.attachmentsJson || nextAttach;
          const sharedYt =
            params.youtubeUrlsJson !== undefined
              ? nextYt
              : shared?.youtubeUrlsJson || nextYt;
          const sharedLinks =
            params.relatedLinksJson !== undefined
              ? nextLinks
              : shared?.relatedLinksJson || nextLinks;

          const sharedTitle =
            params.projectTitle !== undefined ? nextTitle : shared?.projectTitle || nextTitle;
          const sharedBaseTitle =
            params.projectTitle !== undefined
              ? nextBaseTitle
              : shared?.baseProjectTitle || nextBaseTitle;

          spckUploadRepo.upsert({
            classId: params.classId,
            studentId: params.studentId,
            localFolderPath: nextFolder,
            matchScore: shared?.matchScore ?? 1.0,
            isConfirmedByTeacher: nextConfirmed,
            projectTitle: sharedTitle,
            baseProjectTitle: sharedBaseTitle,
            thumbnailPath: sharedThumb,
            screenshotsJson: sharedScreens,
            attachmentsJson: sharedAttach,
            youtubeUrlsJson: sharedYt,
            relatedLinksJson: sharedLinks,
            teacherComment: nextComment,
            contentHash: nextApprovedHash
              ? computeSpckContentHash({
                  classId: params.classId,
                  studentId: params.studentId,
                  localFolderPath: nextFolder,
                  isConfirmedByTeacher: nextConfirmed,
                  projectTitle: nextTitle,
                  thumbnailPath: nextThumb,
                  screenshotsJson: nextScreens,
                  attachmentsJson: nextAttach,
                  youtubeUrlsJson: nextYt,
                  relatedLinksJson: nextLinks,
                  teacherComment: nextComment,
                })
              : "",
            status: nextDraftStatus,
            draftSeq: (shared?.draftSeq ?? 0) + 1,
            approvedSessionNumber: nextApprovedHash ? stageInfo.sessionNumber : null,
          });
        }
      } else if (!nextApprovedHash) {
        db.prepare(
          `UPDATE spck_uploads
           SET contentHash = '',
               approvedSessionNumber = NULL,
               verifiedAt = CASE WHEN status IN ('APPROVED', 'VERIFIED') THEN NULL ELSE verifiedAt END,
               status = CASE WHEN status IN ('APPROVED', 'VERIFIED') THEN 'WAITING_APPROVAL' ELSE status END
           WHERE classId = ? AND studentId = ? AND approvedSessionNumber = ?`
        ).run(params.classId, params.studentId, stageInfo.sessionNumber);
      }

      return {
        success: true,
        record: this.findOne(params.classId, params.studentId, stageInfo.sessionNumber)!,
      };
    });
  },

  approveSessionDraft(
    classId: string,
    studentId: string,
    rawSessionNumber: unknown,
    expectedVersion?: number
  ): {
    success: boolean;
    conflict?: boolean;
    reason?: string;
    record: SpckSessionSubmissionRecord;
  } {
    const stageInfo = getSpckStageInfo(rawSessionNumber, "spckSessionRepo.approveSessionDraft");
    const db = getDb();

    return runImmediateTransaction(db, () => {
      const current = this.getOrInitSessionDraft(classId, studentId, stageInfo.sessionNumber);

      if (
        expectedVersion !== undefined &&
        Number.isFinite(expectedVersion) &&
        Number(expectedVersion) !== current.draftVersion
      ) {
        return {
          success: false,
          conflict: true,
          reason: `Phiên bản bản nháp đã thay đổi (expected=${expectedVersion}, actual=${current.draftVersion}).`,
          record: current,
        };
      }

      const formattedTitle = formatSpckSessionTitle(current.projectTitle, stageInfo.sessionNumber);
      const titleCheck = validateSpckTitleLength(formattedTitle, stageInfo.sessionNumber);
      if (!titleCheck.valid) {
        return {
          success: false,
          reason: titleCheck.reason || "Tiêu đề dự án không hợp lệ.",
          record: current,
        };
      }

      if (Number(current.isConfirmedByTeacher) !== 1) {
        return {
          success: false,
          reason: "Chưa xác nhận gán đúng học viên.",
          record: current,
        };
      }

      if (!String(current.thumbnailPath || "").trim()) {
        return {
          success: false,
          reason: "Thiếu ảnh đại diện sản phẩm (Thumbnail*).",
          record: current,
        };
      }

      if (!String(current.teacherComment || "").trim()) {
        return {
          success: false,
          reason: "Thiếu bình luận của giáo viên (Bình luận*).",
          record: current,
        };
      }

      const nowRow = db
        .prepare(`SELECT datetime('now', 'localtime') AS nowStr`)
        .get() as { nowStr: string };
      const nowStr = nowRow?.nowStr || new Date().toISOString();

      const updatedRecordForHash = {
        ...current,
        projectTitle: formattedTitle,
      };
      const approvedSessionHash = computeSpckSessionContentHash(
        updatedRecordForHash,
        stageInfo.sessionNumber
      );
      const snapshot = buildSpckSubmissionSnapshot(
        updatedRecordForHash,
        stageInfo.sessionNumber,
        approvedSessionHash,
        nowStr
      );

      const appUpdateRes = db.prepare(
        `UPDATE spck_session_submissions
         SET projectTitle = ?,
             draftStatus = 'APPROVED',
             draftVersion = draftVersion + 1,
             approvedContentHash = ?,
             approvedSnapshotJson = ?,
             approvedAt = ?,
             updatedAt = ?
         WHERE classId = ? AND studentId = ? AND sessionNumber = ? AND draftVersion = ?`
      ).run(
        formattedTitle,
        approvedSessionHash,
        JSON.stringify(snapshot),
        nowStr,
        nowStr,
        classId,
        studentId,
        stageInfo.sessionNumber,
        current.draftVersion
      );

      if (appUpdateRes.changes !== 1) {
        const fresh = this.findOne(classId, studentId, stageInfo.sessionNumber) || current;
        return {
          success: false,
          conflict: true,
          reason: `Phiên bản bản nháp đã thay đổi đồng thời (actual=${fresh.draftVersion}).`,
          record: fresh,
        };
      }

      // Mirror active approved session onto spck_uploads for uploader & legacy compatibility
      const shared = spckUploadRepo.findOne(classId, studentId);
      const legacyHash = computeSpckContentHash({
        classId,
        studentId,
        localFolderPath: current.localFolderPath,
        isConfirmedByTeacher: current.isConfirmedByTeacher,
        projectTitle: formattedTitle,
        thumbnailPath: current.thumbnailPath,
        screenshotsJson: current.screenshotsJson,
        attachmentsJson: current.attachmentsJson,
        youtubeUrlsJson: current.youtubeUrlsJson,
        relatedLinksJson: current.relatedLinksJson,
        teacherComment: current.teacherComment,
      });
      spckUploadRepo.upsert({
        ...(shared || {
          classId,
          studentId,
          matchScore: 1.0,
        }),
        localFolderPath: current.localFolderPath,
        isConfirmedByTeacher: current.isConfirmedByTeacher,
        projectTitle: formattedTitle,
        baseProjectTitle: stripSpckSessionSuffix(formattedTitle),
        thumbnailPath: current.thumbnailPath,
        screenshotsJson: current.screenshotsJson,
        attachmentsJson: current.attachmentsJson,
        youtubeUrlsJson: current.youtubeUrlsJson,
        relatedLinksJson: current.relatedLinksJson,
        teacherComment: current.teacherComment,
        contentHash: legacyHash,
        status: "APPROVED",
        errorMessage: null,
        draftSeq: Number(shared?.draftSeq ?? 0) + 1,
        approvedSessionNumber: stageInfo.sessionNumber,
      });

      return {
        success: true,
        record: this.findOne(classId, studentId, stageInfo.sessionNumber)!,
      };
    });
  },

  markSessionVerifiedFromUpload(
    classId: string,
    studentId: string,
    sessionNumber: SpckSessionSlotNumber,
    uploadRecord: SpckUploadRecord,
    nowStr: string,
    lmsWorkId?: string | null
  ) {
    const db = getDb();
    const current = this.getOrInitSessionDraft(classId, studentId, sessionNumber);
    const sourceRecord = {
      classId,
      studentId,
      localFolderPath: uploadRecord.localFolderPath || current.localFolderPath,
      isConfirmedByTeacher: uploadRecord.isConfirmedByTeacher ?? current.isConfirmedByTeacher,
      projectTitle: uploadRecord.projectTitle || current.projectTitle,
      thumbnailPath: uploadRecord.thumbnailPath || current.thumbnailPath,
      screenshotsJson: uploadRecord.screenshotsJson || current.screenshotsJson,
      attachmentsJson: uploadRecord.attachmentsJson || current.attachmentsJson,
      youtubeUrlsJson: uploadRecord.youtubeUrlsJson || current.youtubeUrlsJson,
      relatedLinksJson: uploadRecord.relatedLinksJson || current.relatedLinksJson,
      teacherComment: uploadRecord.teacherComment || current.teacherComment,
      teacherNote: current.teacherNote,
      quickTagsJson: current.quickTagsJson,
    };
    const sessionHash =
      uploadRecord.contentHash ||
      current.approvedContentHash ||
      computeSpckSessionContentHash(sourceRecord, sessionNumber);
    const snapshot = buildSpckSubmissionSnapshot(
      sourceRecord,
      sessionNumber,
      sessionHash,
      nowStr,
      lmsWorkId
    );

    db.prepare(
      `UPDATE spck_session_submissions
       SET projectTitle = ?,
           thumbnailPath = ?,
           screenshotsJson = ?,
           attachmentsJson = ?,
           youtubeUrlsJson = ?,
           relatedLinksJson = ?,
           teacherComment = ?,
           draftStatus = 'VERIFIED',
           draftVersion = draftVersion + 1,
           approvedContentHash = ?,
           lastAttemptStatus = 'VERIFIED',
           lastAttemptHash = ?,
           lastAttemptAt = ?,
           lastErrorMessage = NULL,
           lastVerifiedHash = ?,
           lastVerifiedAt = ?,
           lastVerifiedLmsWorkId = ?,
           lastVerifiedSnapshotJson = ?,
           missingLegacySnapshot = 0,
           updatedAt = ?
       WHERE classId = ? AND studentId = ? AND sessionNumber = ?`
    ).run(
      sourceRecord.projectTitle,
      sourceRecord.thumbnailPath,
      sourceRecord.screenshotsJson,
      sourceRecord.attachmentsJson,
      sourceRecord.youtubeUrlsJson,
      sourceRecord.relatedLinksJson,
      sourceRecord.teacherComment,
      sessionHash,
      sessionHash,
      nowStr,
      sessionHash,
      nowStr,
      lmsWorkId ?? null,
      JSON.stringify(snapshot),
      nowStr,
      classId,
      studentId,
      sessionNumber
    );
  },

  markSessionPendingVerificationFromUpload(
    classId: string,
    studentId: string,
    sessionNumber: SpckSessionSlotNumber,
    submittedHash: string,
    pendingMessage: string,
    nowStr: string,
    lmsWorkId?: string | null
  ) {
    const db = getDb();
    const current = this.getOrInitSessionDraft(classId, studentId, sessionNumber);
    const sessionAttemptHash =
      current.approvedContentHash ||
      submittedHash ||
      computeSpckSessionContentHash(current, sessionNumber);
    const persistedWorkId =
      String(lmsWorkId || "").trim() || current.lastVerifiedLmsWorkId || null;

    // Preserves any prior lastVerifiedHash/lastVerifiedAt/lastVerifiedSnapshotJson (never fakes VERIFIED),
    // while storing draftStatus = 'PENDING_VERIFICATION' and persisting the confirmed mutated lmsWorkId.
    db.prepare(
      `UPDATE spck_session_submissions
       SET draftStatus = 'PENDING_VERIFICATION',
           draftVersion = draftVersion + 1,
           approvedContentHash = ?,
           lastAttemptStatus = 'PENDING_VERIFICATION',
           lastAttemptHash = ?,
           lastAttemptAt = ?,
           lastErrorMessage = ?,
           lastVerifiedLmsWorkId = ?,
           updatedAt = ?
       WHERE classId = ? AND studentId = ? AND sessionNumber = ?`
    ).run(
      sessionAttemptHash,
      sessionAttemptHash,
      nowStr,
      pendingMessage,
      persistedWorkId,
      nowStr,
      classId,
      studentId,
      sessionNumber
    );
  },

  recordSessionFailedFromUpload(
    classId: string,
    studentId: string,
    sessionNumber: SpckSessionSlotNumber,
    attemptedHash: string,
    errorMessage: string,
    nowStr: string
  ) {
    const db = getDb();
    const current = this.getOrInitSessionDraft(classId, studentId, sessionNumber);
    const sessionAttemptHash =
      current.approvedContentHash ||
      attemptedHash ||
      computeSpckSessionContentHash(current, sessionNumber);

    // Note: lastVerifiedHash, lastVerifiedAt, lastVerifiedLmsWorkId, lastVerifiedSnapshotJson, missingLegacySnapshot
    // are intentionally NOT overwritten so prior successful submission proof is preserved!
    db.prepare(
      `UPDATE spck_session_submissions
       SET draftStatus = 'FAILED',
           lastAttemptStatus = 'FAILED',
           lastAttemptHash = ?,
           lastAttemptAt = ?,
           lastErrorMessage = ?,
           updatedAt = ?
       WHERE classId = ? AND studentId = ? AND sessionNumber = ?`
    ).run(
      sessionAttemptHash,
      nowStr,
      errorMessage,
      nowStr,
      classId,
      studentId,
      sessionNumber
    );
  },

  clearSessionSubmissionHistory(
    classId: string,
    studentId: string,
    rawSessionNumber: unknown,
    options?: {
      clearUnverifiedReceipt?: boolean;
      expectedDraftVersion?: number;
      expectedApprovedContentHash?: string;
      expectedDraftStatus?: string;
      expectRowMissing?: boolean;
    }
  ): { cleared: boolean; skippedDueToConcurrentChange: boolean } {
    const stageInfo = getSpckStageInfo(
      rawSessionNumber,
      "spckSessionRepo.clearSessionSubmissionHistory"
    );
    const db = getDb();
    const hasCasGuard = Boolean(
      options &&
        (options.expectedDraftVersion !== undefined ||
          options.expectedApprovedContentHash !== undefined ||
          options.expectedDraftStatus !== undefined ||
          options.expectRowMissing === true)
    );

    return runImmediateTransaction(db, () => {
      const liveSess = this.findOne(classId, studentId, stageInfo.sessionNumber);
      if (hasCasGuard) {
        if (options?.expectRowMissing && liveSess) {
          return { cleared: false, skippedDueToConcurrentChange: true };
        }
        if (liveSess) {
          if (
            options?.expectedDraftVersion !== undefined &&
            Number(liveSess.draftVersion) !== Number(options.expectedDraftVersion)
          ) {
            return { cleared: false, skippedDueToConcurrentChange: true };
          }
          if (
            options?.expectedApprovedContentHash !== undefined &&
            String(liveSess.approvedContentHash || "") !==
              String(options.expectedApprovedContentHash || "")
          ) {
            return { cleared: false, skippedDueToConcurrentChange: true };
          }
          if (
            options?.expectedDraftStatus !== undefined &&
            String(liveSess.draftStatus || "") !== String(options.expectedDraftStatus || "")
          ) {
            return { cleared: false, skippedDueToConcurrentChange: true };
          }
        }
      }

      if (liveSess) {
        const updateRes = db
          .prepare(
            `UPDATE spck_session_submissions
             SET draftStatus = 'WAITING_APPROVAL',
                 approvedContentHash = '',
                 approvedSnapshotJson = '{}',
                 approvedAt = NULL,
                 lastAttemptStatus = NULL,
                 lastAttemptHash = '',
                 lastAttemptAt = NULL,
                 lastErrorMessage = NULL,
                 lastVerifiedHash = '',
                 lastVerifiedAt = NULL,
                 lastVerifiedLmsWorkId = NULL,
                 lastVerifiedSnapshotJson = '{}',
                 missingLegacySnapshot = 0,
                 updatedAt = datetime('now', 'localtime')
             WHERE classId = ? AND studentId = ? AND sessionNumber = ? AND draftVersion = ?`
          )
          .run(classId, studentId, stageInfo.sessionNumber, liveSess.draftVersion);
        if (hasCasGuard && updateRes.changes !== 1) {
          return { cleared: false, skippedDueToConcurrentChange: true };
        }
      }

      const shared = spckUploadRepo.findOne(classId, studentId);
      if (shared) {
        const sessionMap = parseSpckSessionResults(shared.sessionResultsJson);
        delete sessionMap[String(stageInfo.sessionNumber) as "12" | "13" | "14"];
        const otherSlot =
          shared.approvedSessionNumber &&
          Number(shared.approvedSessionNumber) !== stageInfo.sessionNumber &&
          isValidSpckSessionSlot(shared.approvedSessionNumber)
            ? (Number(shared.approvedSessionNumber) as SpckSessionSlotNumber)
            : undefined;
        const otherSlotRow = otherSlot
          ? this.findOne(classId, studentId, otherSlot)
          : undefined;
        const preserveOtherSessionShared = Boolean(
          otherSlot &&
            (shared.status === "APPROVED" ||
              shared.status === "VERIFIED" ||
              shared.status === "SAVING" ||
              shared.status === "PENDING_VERIFICATION" ||
              otherSlotRow?.draftStatus === "APPROVED" ||
              otherSlotRow?.draftStatus === "VERIFIED")
        );
        if (preserveOtherSessionShared) {
          db.prepare(
            `UPDATE spck_uploads
             SET sessionResultsJson = ?,
                 updatedAt = datetime('now', 'localtime')
             WHERE classId = ? AND studentId = ?`
          ).run(JSON.stringify(sessionMap), classId, studentId);
        } else {
          db.prepare(
            `UPDATE spck_uploads
             SET status = 'WAITING_APPROVAL',
                 contentHash = '',
                 verifiedAt = NULL,
                 errorMessage = NULL,
                 sessionResultsJson = ?,
                 approvedSessionNumber = CASE WHEN approvedSessionNumber = ? THEN NULL ELSE approvedSessionNumber END,
                 updatedAt = datetime('now', 'localtime')
             WHERE classId = ? AND studentId = ?`
          ).run(
            JSON.stringify(sessionMap),
            stageInfo.sessionNumber,
            classId,
            studentId
          );
        }
      }

      // [Finding #02] Never unconditionally wipe an UNVERIFIED durable receipt without explicit deletion proof!
      spckLmsReceiptRepo.clearSession(classId, studentId, stageInfo.sessionNumber, {
        preserveUnverified: options?.clearUnverifiedReceipt !== true,
      });
      return { cleared: true, skippedDueToConcurrentChange: false };
    });
  },

  getStudentSessionAttendanceMap(
    classId: string,
    studentId: string
  ): Record<"12" | "13" | "14", "PRESENT" | "ABSENT" | null> {
    const db = getDb();
    const result: Record<"12" | "13" | "14", "PRESENT" | "ABSENT" | null> = {
      "12": null,
      "13": null,
      "14": null,
    };
    const sessRows = db
      .prepare(
        `SELECT sessionId, sessionNumber FROM classes_sessions
         WHERE classId = ? AND sessionNumber IN (12, 13, 14)`
      )
      .all(classId) as Array<{ sessionId?: string; sessionNumber?: number }>;
    const sessIdBySlot = new Map<number, string>();
    for (const r of sessRows) {
      if (r.sessionNumber && r.sessionId) {
        sessIdBySlot.set(Number(r.sessionNumber), String(r.sessionId));
      }
    }
    for (const slot of [12, 13, 14] as const) {
      const paddedId = `${classId}_SESS_${String(slot).padStart(2, "0")}`;
      const unpaddedId = `${classId}_SESS_${slot}`;
      const resolvedId = sessIdBySlot.get(slot) || paddedId;
      const fbRow = db
        .prepare(
          `SELECT attendanceStatus FROM session_feedbacks
           WHERE classId = ? AND studentId = ? AND sessionId IN (?, ?, ?)
           ORDER BY updatedAt DESC
           LIMIT 1`
        )
        .get(classId, studentId, resolvedId, paddedId, unpaddedId) as
        | { attendanceStatus?: string }
        | undefined;
      const att = String(fbRow?.attendanceStatus || "")
        .trim()
        .toUpperCase();
      if (att === "ABSENT") {
        result[String(slot) as "12" | "13" | "14"] = "ABSENT";
      } else if (att === "PRESENT" || att === "LATE") {
        result[String(slot) as "12" | "13" | "14"] = "PRESENT";
      }
    }
    try {
      const g = globalThis as any;
      if (!(g.__mindxSpckAttendanceCache instanceof Map)) {
        g.__mindxSpckAttendanceCache = new Map<
          string,
          Record<"12" | "13" | "14", "PRESENT" | "ABSENT" | null>
        >();
      }
      g.__mindxSpckAttendanceCache.set(`${classId}::${studentId}`, { ...result });
      g.__mindxSpckAttendanceCache.set(`*::${studentId}`, { ...result });
    } catch {}
    return result;
  },

  markStudentAbsentInSession(
    classId: string,
    studentId: string,
    rawSessionNumber: unknown
  ) {
    const stageInfo = getSpckStageInfo(
      rawSessionNumber,
      "spckSessionRepo.markStudentAbsentInSession"
    );
    const slot = stageInfo.sessionNumber;
    if (slot === 14) {
      return;
    }
    const db = getDb();
    const sessRow = db
      .prepare(
        `SELECT sessionId FROM classes_sessions
         WHERE classId = ? AND sessionNumber = ?
         LIMIT 1`
      )
      .get(classId, slot) as { sessionId?: string } | undefined;
    const paddedId = `${classId}_SESS_${String(slot).padStart(2, "0")}`;
    const unpaddedId = `${classId}_SESS_${slot}`;
    const resolvedId = sessRow?.sessionId || paddedId;
    const existingFb = db
      .prepare(
        `SELECT sessionId FROM session_feedbacks
         WHERE classId = ? AND studentId = ? AND sessionId IN (?, ?, ?)
         LIMIT 1`
      )
      .get(classId, studentId, resolvedId, paddedId, unpaddedId) as
      | { sessionId?: string }
      | undefined;
    if (existingFb?.sessionId) {
      db.prepare(
        `UPDATE session_feedbacks
         SET attendanceStatus = 'ABSENT',
             updatedAt = datetime('now', 'localtime')
         WHERE classId = ? AND studentId = ? AND sessionId IN (?, ?, ?)`
      ).run(classId, studentId, resolvedId, paddedId, unpaddedId);
    } else {
      sessionFeedbackRepo.upsert({
        classId,
        sessionId: resolvedId,
        studentId,
        attendanceStatus: "ABSENT",
        quickTagsJson: "[]",
        teacherNote: "",
        finalText: "",
        status: "DRAFT",
        contentHash: "",
      });
    }
    this.clearAbsentStudentSessionFailure(classId, studentId, slot);
  },

  clearAbsentStudentSessionFailure(
    classId: string,
    studentId: string,
    rawSessionNumber: unknown
  ): boolean {
    const stageInfo = getSpckStageInfo(
      rawSessionNumber,
      "spckSessionRepo.clearAbsentStudentSessionFailure"
    );
    const slot = stageInfo.sessionNumber;
    if (slot === 14) {
      return false;
    }
    const db = getDb();
    let changed = false;

    const shared = spckUploadRepo.findOne(classId, studentId);
    if (shared) {
      const rawCheck = inspectSpckSessionResultsRaw(shared.sessionResultsJson);
      if (Boolean(shared.historyCorrupted) || !rawCheck.valid) {
        return false;
      }
    }

    const sRow = this.findOne(classId, studentId, slot);
    const slotIsReapproved = Boolean(sRow && sRow.draftStatus === "APPROVED");
    if (
      sRow &&
      !slotIsReapproved &&
      !sRow.lastVerifiedAt &&
      !sRow.lastVerifiedHash &&
      (sRow.draftStatus === "FAILED" ||
        sRow.lastAttemptStatus === "FAILED" ||
        sRow.draftStatus === "SAVING")
    ) {
      const nextDraftStatus = String(sRow.teacherComment || "").trim()
        ? "WAITING_APPROVAL"
        : "DRAFT";
      db.prepare(
        `UPDATE spck_session_submissions
         SET draftStatus = ?,
             approvedContentHash = '',
             approvedSnapshotJson = '{}',
             approvedAt = NULL,
             lastAttemptStatus = NULL,
             lastAttemptHash = '',
             lastAttemptAt = NULL,
             lastErrorMessage = NULL,
             updatedAt = datetime('now', 'localtime')
         WHERE classId = ? AND studentId = ? AND sessionNumber = ?`
      ).run(nextDraftStatus, classId, studentId, slot);
      changed = true;
    }

    if (shared) {
      const sessionMap = parseSpckSessionResults(shared.sessionResultsJson);
      const key = String(slot) as "12" | "13" | "14";
      const entry = sessionMap[key];
      const entryNeverVerified = Boolean(
        entry &&
          entry.status === "FAILED" &&
          !entry.lastVerifiedAt &&
          !entry.verifiedAt &&
          !entry.lastVerifiedContentHash
      );
      if (entryNeverVerified) {
        delete sessionMap[key];
      }
      const sharedRepresentsOtherProtectedSession = Boolean(
        shared.approvedSessionNumber &&
          Number(shared.approvedSessionNumber) !== slot &&
          (shared.status === "APPROVED" ||
            shared.status === "VERIFIED" ||
            shared.status === "SAVING" ||
            shared.status === "PENDING_VERIFICATION")
      );
      const sharedRepresentsReapprovedTargetSlot = Boolean(
        slotIsReapproved && Number(shared.approvedSessionNumber) === slot
      );

      if (sharedRepresentsOtherProtectedSession || sharedRepresentsReapprovedTargetSlot) {
        if (entryNeverVerified) {
          db.prepare(
            `UPDATE spck_uploads
             SET sessionResultsJson = ?,
                 updatedAt = datetime('now', 'localtime')
             WHERE classId = ? AND studentId = ?`
          ).run(JSON.stringify(sessionMap), classId, studentId);
          changed = true;
        }
      } else if (
        entryNeverVerified ||
        shared.status === "FAILED" ||
        shared.approvedSessionNumber === slot
      ) {
        const attendanceMap = this.getStudentSessionAttendanceMap(classId, studentId);
        const remainingFailedSlots = ([14, 13, 12] as const).filter((candSlot) => {
          if (candSlot === slot) return false;
          if (
            (candSlot === 12 || candSlot === 13) &&
            attendanceMap[String(candSlot) as "12" | "13"] === "ABSENT"
          ) {
            return false;
          }
          const candEntry = sessionMap[String(candSlot) as "12" | "13" | "14"];
          const candRow = this.findOne(classId, studentId, candSlot);
          return Boolean(
            candEntry?.status === "FAILED" ||
              candRow?.draftStatus === "FAILED" ||
              candRow?.lastAttemptStatus === "FAILED"
          );
        });

        if (remainingFailedSlots.length > 0) {
          const primaryFailedSlot = remainingFailedSlots[0];
          const primaryFailedEntry =
            sessionMap[String(primaryFailedSlot) as "12" | "13" | "14"];
          const primaryFailedRow = this.findOne(
            classId,
            studentId,
            primaryFailedSlot
          );
          const preservedError =
            primaryFailedEntry?.errorMessage ||
            primaryFailedRow?.lastErrorMessage ||
            (shared.approvedSessionNumber !== slot ? shared.errorMessage : null) ||
            shared.errorMessage ||
            null;
          const preservedApprovedSlot =
            shared.approvedSessionNumber && shared.approvedSessionNumber !== slot
              ? shared.approvedSessionNumber
              : primaryFailedSlot;
          if (entryNeverVerified || shared.approvedSessionNumber === slot) {
            db.prepare(
              `UPDATE spck_uploads
               SET status = 'FAILED',
                   errorMessage = ?,
                   sessionResultsJson = ?,
                   approvedSessionNumber = ?,
                   updatedAt = datetime('now', 'localtime')
               WHERE classId = ? AND studentId = ?`
            ).run(
              preservedError,
              JSON.stringify(sessionMap),
              preservedApprovedSlot,
              classId,
              studentId
            );
            changed = true;
          }
        } else {
          const verifiedEntries = (["14", "13", "12"] as const)
            .map((k) => sessionMap[k])
            .filter(
              (e) =>
                e &&
                (e.status === "VERIFIED" ||
                  Boolean(
                    e.lastVerifiedAt || e.verifiedAt || e.lastVerifiedContentHash
                  ))
            );
          const latestVer = verifiedEntries[0];
          const nextSharedStatus = latestVer
            ? "VERIFIED"
            : String(shared.teacherComment || "").trim()
            ? "WAITING_APPROVAL"
            : "DRAFT";
          const nextVerifiedAt = latestVer
            ? latestVer.verifiedAt ||
              latestVer.lastVerifiedAt ||
              shared.verifiedAt ||
              null
            : shared.verifiedAt || null;
          const nextContentHash = latestVer
            ? latestVer.submittedContentHash ||
              latestVer.lastVerifiedContentHash ||
              shared.contentHash ||
              ""
            : "";
          db.prepare(
            `UPDATE spck_uploads
             SET status = ?,
                 contentHash = ?,
                 verifiedAt = ?,
                 errorMessage = NULL,
                 sessionResultsJson = ?,
                 approvedSessionNumber = CASE WHEN approvedSessionNumber = ? THEN NULL ELSE approvedSessionNumber END,
                 updatedAt = datetime('now', 'localtime')
             WHERE classId = ? AND studentId = ?`
          ).run(
            nextSharedStatus,
            nextContentHash,
            nextVerifiedAt,
            JSON.stringify(sessionMap),
            slot,
            classId,
            studentId
          );
          changed = true;
        }
      }
    }

    return changed;
  },

  buildStudentSessionHistorySummary(
    classId: string,
    studentId: string,
    options?: {
      readOnly?: boolean;
      isSharedFolderOwnedByOther?: (slot: 12 | 13 | 14, folderPath: string) => boolean;
    }
  ): {
    historyCorrupted: boolean;
    historyCorruptedReason: string | null;
    hasLegacyUnknownSessionHistory: boolean;
    legacyHistoryMeta: Record<string, any> | null;
    sessions: Record<"12" | "13" | "14", SpckSessionHistoryCellSummary>;
  } {
    const attendanceMap = this.getStudentSessionAttendanceMap(classId, studentId);
    let shared = spckUploadRepo.findOne(classId, studentId);
    let sessionRowsMap = this.findByStudent(classId, studentId);
    const initialRawInspection = inspectSpckSessionResultsRaw(shared?.sessionResultsJson);
    const initialHistoryCorrupted =
      Boolean(shared?.historyCorrupted) || !initialRawInspection.valid;
    let legacyResultsMap = parseSpckSessionResults(shared?.sessionResultsJson);

    let healedAbsentFailure = false;
    if (!options?.readOnly && !initialHistoryCorrupted) {
      for (const slot of [12, 13] as const) {
        const key = String(slot) as "12" | "13";
        if (attendanceMap[key] !== "ABSENT") continue;
        const sRow = sessionRowsMap[key];
        if (sRow?.draftStatus === "APPROVED") continue;
        const legEntry = legacyResultsMap[key];
        const hasPriorVerified = Boolean(
          sRow?.lastVerifiedAt ||
            sRow?.lastVerifiedHash ||
            legEntry?.verifiedAt ||
            legEntry?.lastVerifiedAt ||
            legEntry?.lastVerifiedContentHash ||
            legEntry?.status === "VERIFIED"
        );
        if (
          !hasPriorVerified &&
          (sRow?.draftStatus === "FAILED" ||
            sRow?.lastAttemptStatus === "FAILED" ||
            legEntry?.status === "FAILED")
        ) {
          if (this.clearAbsentStudentSessionFailure(classId, studentId, slot)) {
            healedAbsentFailure = true;
          }
        }
      }
    }
    if (healedAbsentFailure) {
      shared = spckUploadRepo.findOne(classId, studentId);
      sessionRowsMap = this.findByStudent(classId, studentId);
      legacyResultsMap = parseSpckSessionResults(shared?.sessionResultsJson);
    }

    const rawInspection = inspectSpckSessionResultsRaw(shared?.sessionResultsJson);

    const historyCorrupted =
      Boolean(shared?.historyCorrupted) || !rawInspection.valid;
    const historyCorruptedReason =
      shared?.historyCorruptedReason || rawInspection.corruptedReason || null;

    const hasLegacyUnknownSessionHistory = Boolean(shared?.hasLegacyUnknownSessionHistory);
    let legacyHistoryMeta: Record<string, any> | null = null;
    if (shared?.legacyHistoryMetaJson && shared.legacyHistoryMetaJson !== "{}") {
      try {
        legacyHistoryMeta = JSON.parse(shared.legacyHistoryMetaJson);
      } catch {}
    }

    const sessions = {} as Record<"12" | "13" | "14", SpckSessionHistoryCellSummary>;

    for (const slot of [12, 13, 14] as const) {
      const key = String(slot) as "12" | "13" | "14";
      const stageInfo = getSpckStageInfo(slot);
      const sRow = sessionRowsMap[key];
      const legEntry = legacyResultsMap[key];

      const lastAttemptStatus = sRow?.lastAttemptStatus || legEntry?.status || null;
      const lastAttemptAt = sRow?.lastAttemptAt || legEntry?.updatedAt || null;
      const lastErrorMessage = sRow?.lastErrorMessage || legEntry?.errorMessage || null;
      const lastVerifiedHash =
        sRow?.lastVerifiedHash || legEntry?.lastVerifiedContentHash || (legEntry?.status === "VERIFIED" ? legEntry.submittedContentHash : "") || null;
      const lastVerifiedAt =
        sRow?.lastVerifiedAt || legEntry?.lastVerifiedAt || (legEntry?.status === "VERIFIED" ? legEntry.verifiedAt : null) || null;
      const lastVerifiedLmsWorkId = sRow?.lastVerifiedLmsWorkId || legEntry?.lmsWorkId || null;
      const missingLegacySnapshot = Boolean(sRow?.missingLegacySnapshot) || Boolean(lastVerifiedAt && !sRow?.lastVerifiedSnapshotJson);

      const snapshot = parseSpckSubmissionSnapshot(sRow?.lastVerifiedSnapshotJson);
      const driftCheck = checkSpckSnapshotFileDrift(snapshot);

      let currentSessionHash = "";
      let currentRawHash = "";
      if (lastVerifiedHash && sRow && sRow.lastAttemptHash) {
        currentSessionHash = computeSpckSessionContentHash(sRow, slot);
        currentRawHash = computeSpckContentHash(sRow);
      }
      const hashChangedFromVerified = Boolean(
        lastVerifiedHash &&
          sRow &&
          sRow.lastAttemptHash &&
          currentSessionHash !== sRow.lastVerifiedHash &&
          currentRawHash !== sRow.lastVerifiedHash
      );
      const hasUnsubmittedChanges = Boolean(
        lastVerifiedHash &&
          sRow &&
          (hashChangedFromVerified ||
            sRow.draftStatus === "WAITING_APPROVAL" ||
            sRow.draftStatus === "DRAFT")
      );

      const newerShared = this.hasNewerSharedResources(
        shared,
        sRow,
        options?.isSharedFolderOwnedByOther
          ? {
              isOwnedByOther: () => {
                const sharedRawFolder = String(shared?.localFolderPath || "").trim();
                return sharedRawFolder
                  ? Boolean(options.isSharedFolderOwnedByOther!(slot, sharedRawFolder))
                  : false;
              },
            }
          : undefined
      );

      let displayState: SpckSessionHistoryCellSummary["displayState"] = "NOT_SUBMITTED";
      let badgeLabel = "Chưa nộp";

      if (historyCorrupted && !lastAttemptStatus && !lastVerifiedAt) {
        displayState = "CORRUPTED";
        badgeLabel = "Cần kiểm tra";
      } else if (
        sRow?.draftStatus === "PENDING_VERIFICATION" ||
        lastAttemptStatus === "PENDING_VERIFICATION"
      ) {
        displayState = "PENDING_VERIFICATION";
        badgeLabel = "Đã gửi — chờ đối chiếu (trần 20)";
      } else if (lastAttemptStatus === "FAILED" && lastVerifiedAt) {
        displayState = "FAILED_AFTER_VERIFIED";
        badgeLabel = `Lỗi nộp lại (đã nộp ${lastVerifiedAt.slice(0, 10)})`;
      } else if (
        (slot === 12 || slot === 13) &&
        attendanceMap[key] === "ABSENT" &&
        !historyCorrupted &&
        !lastVerifiedAt &&
        lastAttemptStatus !== "VERIFIED"
      ) {
        displayState = "ABSENT_EXEMPT";
        badgeLabel = "Vắng mặt (Miễn nộp)";
      } else if (lastAttemptStatus === "FAILED") {
        displayState = "FAILED";
        badgeLabel = "Lỗi";
      } else if (lastVerifiedAt || lastAttemptStatus === "VERIFIED") {
        if (driftCheck.hasFileDrift) {
          displayState = "VERIFIED_FILE_DRIFT";
          badgeLabel = "Đã nộp (tệp gốc đã đổi)";
        } else if (hasUnsubmittedChanges) {
          displayState = "VERIFIED_WITH_UNSUBMITTED_EDITS";
          badgeLabel = "Đã nộp (có bản sửa mới)";
        } else {
          displayState = "VERIFIED";
          badgeLabel = "Đã nộp";
        }
      } else if (hasLegacyUnknownSessionHistory) {
        displayState = "UNKNOWN_LEGACY";
        badgeLabel = "Chưa xác định";
      }

      sessions[key] = {
        sessionNumber: slot,
        stageNumber: stageInfo.stageNumber,
        stageCode: stageInfo.stageCode,
        displayState,
        badgeLabel,
        attendanceStatus: attendanceMap[key],
        draftStatus: sRow?.draftStatus || "DRAFT",
        draftVersion: sRow?.draftVersion ?? 0,
        isDraftInitialized: Boolean(sRow?.isDraftInitialized),
        hasUnsubmittedChanges,
        hasNewerSharedResources: newerShared,
        hasFileDriftAfterVerified: driftCheck.hasFileDrift,
        driftedFiles: driftCheck.driftedFiles,
        lastAttemptStatus,
        lastAttemptAt,
        lastErrorMessage,
        lastVerifiedHash,
        lastVerifiedAt,
        lastVerifiedLmsWorkId,
        lastVerifiedSnapshot: snapshot,
        missingLegacySnapshot,
      };
    }

    return {
      historyCorrupted,
      historyCorruptedReason,
      hasLegacyUnknownSessionHistory,
      legacyHistoryMeta,
      sessions,
    };
  },
};

export interface JobLogRecord {
  id?: number;
  jobId: string;
  jobType: string;
  classId?: string | null;
  sessionId?: string | null;
  studentId?: string | null;
  submissionId?: string | null;
  level: "DEBUG" | "INFO" | "WARN" | "ERROR" | "SUCCESS";
  message: string;
  detailsJson?: string | null;
  timestamp?: string;
}

export const jobLogRepo = {
  add(record: JobLogRecord) {
    const db = getDb();
    const stmt = db.prepare(`
      INSERT INTO job_logs (jobId, jobType, classId, sessionId, studentId, submissionId, level, message, detailsJson, timestamp)
      VALUES (@jobId, @jobType, @classId, @sessionId, @studentId, @submissionId, @level, @message, @detailsJson, datetime('now', 'localtime'))
    `);
    return stmt.run({
      jobId: record.jobId,
      jobType: record.jobType,
      classId: record.classId ?? null,
      sessionId: record.sessionId ?? null,
      studentId: record.studentId ?? null,
      submissionId: record.submissionId ?? null,
      level: record.level || "INFO",
      message: record.message,
      detailsJson: record.detailsJson ?? null,
    });
  },

  getRecentLogs(limit = 100): JobLogRecord[] {
    const db = getDb();
    return db
      .prepare(`SELECT * FROM job_logs ORDER BY id DESC LIMIT ?`)
      .all(limit) as JobLogRecord[];
  },
};

export const scoreMatrixRepo = {
  save(classId: string, matrixData: any) {
    const normalizedId = classId.trim().toUpperCase();
    if (!normalizedId) {
      throw new Error("[scoreMatrixRepo] classId không được để trống.");
    }
    if (
      !matrixData ||
      typeof matrixData !== "object" ||
      matrixData.success !== true ||
      !Array.isArray(matrixData.columns) ||
      matrixData.columns.length === 0 ||
      !Array.isArray(matrixData.rows) ||
      matrixData.rows.length === 0
    ) {
      throw new Error(
        `[scoreMatrixRepo] Từ chối lưu ma trận điểm rỗng, chưa thành công (success !== true) hoặc không hợp lệ cho lớp ${normalizedId} để bảo vệ cache hiện có.`
      );
    }
    if (
      matrixData.classId &&
      String(matrixData.classId).trim().toUpperCase() !== normalizedId
    ) {
      throw new Error(
        `[scoreMatrixRepo] Xung đột mã lớp khi lưu bảng điểm: expected=${normalizedId}, actual=${matrixData.classId}`
      );
    }

    const colIds = new Set<string>();
    for (const col of matrixData.columns) {
      const cid = String(col?.columnId || "").trim();
      if (!cid || colIds.has(cid)) {
        throw new Error(
          `[scoreMatrixRepo] Cột bài tập thiếu columnId hoặc bị trùng lặp ('${cid}') trong lớp ${normalizedId}.`
        );
      }
      colIds.add(cid);
    }

    const validCellStatuses = new Set([
      "GRADED",
      "SUBMITTED_UNGRADED",
      "NOT_SUBMITTED",
      "REDO_REQUESTED",
    ]);

    const rowStudentIds = new Set<string>();
    for (const row of matrixData.rows) {
      const sid = String(row?.studentId || "").trim();
      if (!sid || rowStudentIds.has(sid)) {
        throw new Error(
          `[scoreMatrixRepo] Dòng học viên thiếu studentId hoặc bị trùng lặp ('${sid}') trong lớp ${normalizedId}.`
        );
      }
      rowStudentIds.add(sid);

      if (!row.cells || typeof row.cells !== "object" || Array.isArray(row.cells)) {
        throw new Error(
          `[scoreMatrixRepo] Học viên '${sid}' thiếu danh sách ô điểm (cells) trong lớp ${normalizedId}.`
        );
      }

      for (const cellKey of Object.keys(row.cells)) {
        if (!colIds.has(cellKey)) {
          throw new Error(
            `[scoreMatrixRepo] Học viên '${sid}' chứa ô điểm có mã cột lạ '${cellKey}' không nằm trong danh sách cột của lớp ${normalizedId}.`
          );
        }
      }

      for (const cid of colIds) {
        const cell = row.cells[cid];
        if (!cell || typeof cell !== "object" || !validCellStatuses.has(String(cell.status))) {
          throw new Error(
            `[scoreMatrixRepo] Học viên '${sid}' có trạng thái ô điểm không hợp lệ ('${cell?.status}') tại cột '${cid}' trong lớp ${normalizedId}.`
          );
        }
        if (typeof cell.columnId !== "string" || cell.columnId.trim() !== cid) {
          throw new Error(
            `[scoreMatrixRepo] Ô điểm của học viên '${sid}' tại cột '${cid}' thiếu hoặc sai lệch columnId ('${cell.columnId}').`
          );
        }
        if (
          typeof cell.maxScore !== "number" ||
          !Number.isFinite(cell.maxScore) ||
          cell.maxScore <= 0 ||
          cell.maxScore > 100
        ) {
          throw new Error(
            `[scoreMatrixRepo] Ô điểm của học viên '${sid}' tại cột '${cid}' thiếu hoặc có maxScore không hợp lệ (${cell.maxScore}).`
          );
        }
        const maxScore = cell.maxScore;

        if (!("score" in cell) || cell.score === undefined) {
          throw new Error(
            `[scoreMatrixRepo] Ô điểm của học viên '${sid}' tại cột '${cid}' thiếu trường bắt buộc 'score'.`
          );
        }

        if (cell.status === "GRADED") {
          if (
            typeof cell.score !== "number" ||
            !Number.isFinite(cell.score) ||
            cell.score < 0 ||
            cell.score > maxScore
          ) {
            throw new Error(
              `[scoreMatrixRepo] Ô điểm GRADED của học viên '${sid}' tại cột '${cid}' có điểm số không hợp lệ (score=${cell.score}, maxScore=${maxScore}).`
            );
          }
        } else if (cell.status === "SUBMITTED_UNGRADED" || cell.status === "NOT_SUBMITTED") {
          if (cell.score !== null) {
            throw new Error(
              `[scoreMatrixRepo] Ô điểm '${cell.status}' của học viên '${sid}' tại cột '${cid}' bắt buộc có score=null (actual=${cell.score}).`
            );
          }
        } else if (cell.status === "REDO_REQUESTED") {
          if (
            cell.score !== null &&
            (typeof cell.score !== "number" ||
              !Number.isFinite(cell.score) ||
              cell.score < 0 ||
              cell.score > maxScore)
          ) {
            throw new Error(
              `[scoreMatrixRepo] Ô điểm REDO_REQUESTED của học viên '${sid}' tại cột '${cid}' có điểm số không hợp lệ (score=${cell.score}).`
            );
          }
        }

        if (
          cell.quizScore !== null &&
          cell.quizScore !== undefined &&
          (typeof cell.quizScore !== "number" ||
            !Number.isFinite(cell.quizScore) ||
            cell.quizScore < 0 ||
            cell.quizScore > 100)
        ) {
          throw new Error(
            `[scoreMatrixRepo] Ô điểm của học viên '${sid}' tại cột '${cid}' có điểm Quiz không hợp lệ (quizScore=${cell.quizScore}).`
          );
        }
      }
    }

    const db = getDb();
    return db
      .prepare(`
        INSERT INTO score_matrix_cache (classId, matrixJson, updatedAt)
        VALUES (?, ?, datetime('now', 'localtime'))
        ON CONFLICT(classId) DO UPDATE SET
          matrixJson = excluded.matrixJson,
          updatedAt = datetime('now', 'localtime')
      `)
      .run(normalizedId, JSON.stringify(matrixData));
  },

  findByClass(classId: string): { matrix: any; updatedAt: string } | null {
    const normalizedId = classId.trim().toUpperCase();
    if (!normalizedId) return null;
    const db = getDb();
    const row = db
      .prepare(`SELECT matrixJson, updatedAt FROM score_matrix_cache WHERE classId = ?`)
      .get(normalizedId) as { matrixJson: string; updatedAt: string } | undefined;

    if (!row) return null;
    try {
      return {
        matrix: JSON.parse(row.matrixJson),
        updatedAt: row.updatedAt,
      };
    } catch {
      return null;
    }
  },
};

export interface SpckSession14CompetencyScores {
  knowledgeInClass: number;      // [ĐNL] Kiến thức học viên đã được học tại lớp (1..5)
  knowledgeSelfStudy: number;    // [ĐNL] Kiến thức học viên tự học (1..5)
  skillCommunication: number;    // [ĐNL] Kỹ năng giao tiếp, hợp tác (1..5)
  skillComputerUse: number;      // [ĐNL] Kỹ năng sử dụng máy tính (1..5)
  skillProblemSolving: number;   // [ĐNL] Kỹ năng giải quyết vấn đề (1..5)
  skillCreativity: number;       // [ĐNL] Tư duy sáng tạo (1..5)
  skillComputational: number;    // [ĐNL] Tư duy máy tính (1..5)
  attitudeHomework: number;      // [ĐNL] Thái độ luyện tập về nhà (1..5)
  attitudeInClass: number;       // [ĐNL] Thái độ học tập trên lớp (1..5)
}

export interface SpckSession14DemoScores {
  algorithm: number;             // Tư duy máy tính, tư duy thuật toán (max 1.5)
  creativity: number;            // Tư duy sáng tạo (max 1.0)
  communication: number;         // Kỹ năng giao tiếp, hợp tác (max 0.5)
  problemSolving: number;        // Giải quyết vấn đề (max 1.0)
  computerSkills: number;        // Kỹ năng sử dụng máy tính (max 1.0)
}

export interface SpckSession14EvaluationRecord {
  id?: number;
  classId: string;
  studentId: string;
  competencyJson: string;
  competencyTotalScore: number;
  competencySourceJson?: string;
  demoScoresJson: string;
  demoTotalScore: number;
  demoRawTotalScore?: number;
  demoSourcePath: string;
  demoJudgeNote: string;
  learnedFromMindx: string;
  suggestionsFromMindx: string;
  futureDirection: string;
  awardRanking?: string;
  awardRankGrade?: number | null;
  quickTagsJson: string;
  teacherNote: string;
  draftVersion: number;
  status: "DRAFT" | "WAITING_APPROVAL" | "APPROVED" | "VERIFIED" | "FAILED";
  contentHash: string;
  verifiedAt?: string | null;
  errorMessage?: string | null;
  createdAt?: string;
  updatedAt?: string;
}

export const DEFAULT_SESSION14_COMPETENCY_SCORES: SpckSession14CompetencyScores = {
  knowledgeInClass: 4,
  knowledgeSelfStudy: 4,
  skillCommunication: 4,
  skillComputerUse: 4,
  skillProblemSolving: 4,
  skillCreativity: 4,
  skillComputational: 4,
  attitudeHomework: 4,
  attitudeInClass: 4,
};

export const DEFAULT_SESSION14_DEMO_SCORES: SpckSession14DemoScores = {
  algorithm: 0,
  creativity: 0,
  communication: 0,
  problemSolving: 0,
  computerSkills: 0,
};

/**
 * Ordered strictly to match MindX LMS Modal Cột 2 DOM radio groups `DOM[0..8]`:
 * - DOM[0]: `knowledgeSelfStudy` (`665e7d33181e0e47f6c63768` — Kiến thức học viên tự học)
 * - DOM[1]: `knowledgeInClass` (`668d69d8e71f90e7630ce16c` — Kiến thức học viên đã được học tại lớp)
 * - DOM[2]: `skillCommunication` (`668e2e7de71f90e7630d4316` — Kỹ năng giao tiếp, hợp tác)
 * - DOM[3]: `skillComputerUse` (`668e2ce1e71f90e7630d406f` — Kỹ năng sử dụng máy tính)
 * - DOM[4]: `skillProblemSolving` (`668e0f48e71f90e7630d2db6` — Kỹ năng giải quyết vấn đề)
 * - DOM[5]: `skillCreativity` (`668d6a69e71f90e7630ce198` — Tư duy sáng tạo)
 * - DOM[6]: `skillComputational` (`668d6a25e71f90e7630ce187` — Tư duy máy tính / thuật toán)
 * - DOM[7]: `attitudeHomework` (`668e2f5be71f90e7630d44c1` — Thái độ luyện tập về nhà)
 * - DOM[8]: `attitudeInClass` (`668e2eaee71f90e7630d434f` — Thái độ học tập trên lớp)
 */
export const SESSION14_COMPETENCY_KEYS: Array<keyof SpckSession14CompetencyScores> = [
  "knowledgeSelfStudy",
  "knowledgeInClass",
  "skillCommunication",
  "skillComputerUse",
  "skillProblemSolving",
  "skillCreativity",
  "skillComputational",
  "attitudeHomework",
  "attitudeInClass",
];

export const SESSION14_DEMO_LIMITS: Record<keyof SpckSession14DemoScores, number> = {
  algorithm: 1.5,
  creativity: 1.0,
  communication: 0.5,
  problemSolving: 1.0,
  computerSkills: 1.0,
};

export const SESSION14_DEMO_LIMITS_ROBOTICS: Record<keyof SpckSession14DemoScores, number> = {
  algorithm: 1.25,
  creativity: 0.75,
  communication: 1.0,
  computerSkills: 0.5,
  problemSolving: 1.5,
};

export const SESSION14_DEMO_LIMITS_LEGO_ROBOTICS: Record<keyof SpckSession14DemoScores, number> = {
  algorithm: 1.0,
  creativity: 1.0,
  communication: 1.0,
  computerSkills: 1.0,
  problemSolving: 1.0,
};

export function isLegoRoboticsClassCode(
  classId?: string | null,
  courseName?: string | null
): boolean {
  return isLegoRoboticsClassCodePure(classId, courseName);
}

export function isRoboticsClassCode(classId?: string | null): boolean {
  const s = String(classId || "").trim().toUpperCase();
  if (!s) return false;
  if (isLegoRoboticsClassCode(s)) return true;
  return /(?:^|[-_\s])(ROB|ROBO|ROBOT|ROBOTICS|PREB|PREA|PREI|ARM|ARMA|ARMB|ARMI|SEM|SEMA|SEMB|SEMI|EV3|VEX|SPIKE|WEDO|ARDUINO)[A-Z0-9]*\b/i.test(
    s
  );
}

export function isCsiClassCode(classId?: string | null): boolean {
  if (isRoboticsClassCode(classId)) return false;
  const s = String(classId || "").trim().toUpperCase();
  if (!s) return false;
  return /(?:^|[-_\s])CSI(?:\d|$|[-_\s])/i.test(s);
}

export function getSession14DemoLimitsForClass(
  classId?: string | null
): Record<keyof SpckSession14DemoScores, number> {
  if (isLegoRoboticsClassCode(classId)) {
    return SESSION14_DEMO_LIMITS_LEGO_ROBOTICS;
  }
  if (isRoboticsClassCode(classId)) {
    return SESSION14_DEMO_LIMITS_ROBOTICS;
  }
  const s = String(classId || "").trim().toUpperCase();
  const match = s.match(
    /(?:^|[-_\s])(GMB|GMA|GMI|PTA|PTI|PSI|PTB|SB|SA|SI|GB|GA|GI|JSB|JSA|JSI|CSB|CSA|CSI)(?:\d|$|[-_\s])/i
  );
  const token = match ? match[1].toUpperCase() : "";
  if (
    token === "GB" ||
    token === "GA" ||
    token === "GI" ||
    token === "GMB" ||
    token === "GMA" ||
    token === "GMI"
  ) {
    return {
      algorithm: 2.0,
      creativity: 1.0,
      communication: 0.5,
      problemSolving: 0.5,
      computerSkills: 1.0,
    };
  }
  if (token === "SB") {
    return {
      algorithm: 2.5,
      creativity: 1.0,
      communication: 0.5,
      problemSolving: 0.5,
      computerSkills: 0.5,
    };
  }
  if (token === "SA" || token === "SI") {
    return {
      algorithm: 2.5,
      creativity: 0.5,
      communication: 0.5,
      problemSolving: 0.5,
      computerSkills: 1.0,
    };
  }
  if (token === "PTI" || token === "PSI") {
    return {
      algorithm: 2.0,
      creativity: 1.0,
      communication: 0.5,
      problemSolving: 1.0,
      computerSkills: 0.5,
    };
  }
  if (token === "JSI") {
    return {
      algorithm: 1.75,
      creativity: 1.0,
      communication: 0.5,
      problemSolving: 0.75,
      computerSkills: 1.0,
    };
  }
  if (token === "CSA") {
    return {
      algorithm: 2.0,
      creativity: 0.5,
      communication: 1.0,
      problemSolving: 0.75,
      computerSkills: 0.75,
    };
  }
  if (token === "CSI") {
    return {
      algorithm: 2.0,
      creativity: 0.5,
      communication: 1.0,
      problemSolving: 1.0,
      computerSkills: 0.5,
    };
  }
  return SESSION14_DEMO_LIMITS;
}

export function parseSession14CompetencyScores(
  raw?: string | Partial<SpckSession14CompetencyScores> | null
): SpckSession14CompetencyScores {
  let obj: any = {};
  if (typeof raw === "string" && raw.trim()) {
    try {
      obj = JSON.parse(raw);
    } catch {
      obj = {};
    }
  } else if (raw && typeof raw === "object") {
    obj = raw;
  }

  const clampRating = (val: unknown, fallback = 4): number => {
    const n = Number(val);
    if (!Number.isFinite(n)) return fallback;
    const rounded = Math.round(n);
    if (rounded < 1) return 1;
    if (rounded > 5) return 5;
    return rounded;
  };

  return {
    knowledgeInClass: clampRating(obj.knowledgeInClass, DEFAULT_SESSION14_COMPETENCY_SCORES.knowledgeInClass),
    knowledgeSelfStudy: clampRating(obj.knowledgeSelfStudy, DEFAULT_SESSION14_COMPETENCY_SCORES.knowledgeSelfStudy),
    skillCommunication: clampRating(obj.skillCommunication, DEFAULT_SESSION14_COMPETENCY_SCORES.skillCommunication),
    skillComputerUse: clampRating(obj.skillComputerUse, DEFAULT_SESSION14_COMPETENCY_SCORES.skillComputerUse),
    skillProblemSolving: clampRating(obj.skillProblemSolving, DEFAULT_SESSION14_COMPETENCY_SCORES.skillProblemSolving),
    skillCreativity: clampRating(obj.skillCreativity, DEFAULT_SESSION14_COMPETENCY_SCORES.skillCreativity),
    skillComputational: clampRating(obj.skillComputational, DEFAULT_SESSION14_COMPETENCY_SCORES.skillComputational),
    attitudeHomework: clampRating(obj.attitudeHomework, DEFAULT_SESSION14_COMPETENCY_SCORES.attitudeHomework),
    attitudeInClass: clampRating(obj.attitudeInClass, DEFAULT_SESSION14_COMPETENCY_SCORES.attitudeInClass),
  };
}

export const LEGO_COMPETENCY_KEYS: ReadonlyArray<keyof SpckSession14CompetencyScores> = [
  "knowledgeInClass",
  "skillComputational",
  "skillProblemSolving",
  "skillCreativity",
  "skillComputerUse",
  "skillCommunication",
  "attitudeInClass",
];

export function calculateCompetencyAverageScore(
  scores: SpckSession14CompetencyScores,
  classId?: string | null
): number {
  const keys = isLegoRoboticsClassCode(classId)
    ? LEGO_COMPETENCY_KEYS
    : SESSION14_COMPETENCY_KEYS;
  const sum = keys.reduce((acc, key) => acc + (Number(scores[key]) || 0), 0);
  return Math.round((sum / keys.length) * 100) / 100;
}

/**
 * Lossless 4-decimal rebalance for raw Demo criteria when importing CSI/ROB/Legacy spreadsheets
 * into a target class's MindX LMS rubric (e.g., general ROB 5.0 -> LEGO 5x1.0 without losing 4.375 precision).
 */
export function rebalanceRawDemoScoresForClass4dp(
  raw: Partial<Record<keyof SpckSession14DemoScores, number>>,
  classId?: string | null
): { applied: boolean; scores: SpckSession14DemoScores } {
  const limits = getSession14DemoLimitsForClass(classId);
  const rawAlgo = Number(raw.algorithm);
  const rawCrea = Number(raw.creativity);
  const rawComm = Number(raw.communication);
  const rawProb = Number(raw.problemSolving);
  const rawComp = Number(raw.computerSkills);

  let algo = Number.isFinite(rawAlgo) ? rawAlgo : 0;
  let crea = Number.isFinite(rawCrea) ? rawCrea : 0;
  let comm = Number.isFinite(rawComm) ? rawComm : 0;
  let prob = Number.isFinite(rawProb) ? rawProb : 0;
  let comp = Number.isFinite(rawComp) ? rawComp : 0;
  let applied = false;

  if (
    isCsiClassCode(classId) &&
    Number.isFinite(rawCrea) &&
    rawCrea > limits.creativity + 1e-6 &&
    rawCrea <= 1.0 + 1e-6 &&
    (!Number.isFinite(rawAlgo) || (rawAlgo >= 0 && rawAlgo <= 1.5 + 1e-6))
  ) {
    const safeAlgo = Number.isFinite(rawAlgo) && rawAlgo >= 0 ? rawAlgo : 0;
    const overflow = rawCrea - limits.creativity;
    algo = Math.min(limits.algorithm, safeAlgo + overflow);
    crea = limits.creativity;
    applied = true;
  } else if (isLegoRoboticsClassCode(classId)) {
    const sumRaw = algo + crea + comm + comp + prob;
    const inSourceBounds =
      algo >= 0 &&
      algo <= 1.5 + 1e-6 &&
      crea >= 0 &&
      crea <= 1.0 + 1e-6 &&
      comm >= 0 &&
      comm <= 1.0 + 1e-6 &&
      comp >= 0 &&
      comp <= 1.0 + 1e-6 &&
      prob >= 0 &&
      prob <= 1.5 + 1e-6 &&
      sumRaw <= 5.0 + 1e-6;
    const hasLegoExcess =
      algo > limits.algorithm + 1e-6 ||
      crea > limits.creativity + 1e-6 ||
      comm > limits.communication + 1e-6 ||
      comp > limits.computerSkills + 1e-6 ||
      prob > limits.problemSolving + 1e-6;
    if (inSourceBounds && hasLegoExcess) {
      const vals: Record<keyof SpckSession14DemoScores, number> = {
        algorithm: Math.min(limits.algorithm, algo),
        creativity: Math.min(limits.creativity, crea),
        communication: Math.min(limits.communication, comm),
        computerSkills: Math.min(limits.computerSkills, comp),
        problemSolving: Math.min(limits.problemSolving, prob),
      };
      let overflow =
        Math.max(0, algo - limits.algorithm) +
        Math.max(0, crea - limits.creativity) +
        Math.max(0, comm - limits.communication) +
        Math.max(0, comp - limits.computerSkills) +
        Math.max(0, prob - limits.problemSolving);
      const fillOrder: Array<keyof SpckSession14DemoScores> = [
        "creativity",
        "computerSkills",
        "communication",
        "algorithm",
        "problemSolving",
      ];
      for (const k of fillOrder) {
        if (overflow <= 1e-6) break;
        const room = Math.max(0, limits[k] - vals[k]);
        const add = Math.min(room, overflow);
        vals[k] = Math.round((vals[k] + add) * 10000) / 10000;
        overflow -= add;
      }
      algo = vals.algorithm;
      crea = vals.creativity;
      comm = vals.communication;
      comp = vals.computerSkills;
      prob = vals.problemSolving;
      applied = true;
    }
  } else if (isRoboticsClassCode(classId) && !isLegoRoboticsClassCode(classId)) {
    const inLegacyBounds =
      algo >= 0 &&
      algo <= 1.5 + 1e-6 &&
      crea >= 0 &&
      crea <= 1.0 + 1e-6 &&
      comm >= 0 &&
      comm <= 0.5 + 1e-6 &&
      comp >= 0 &&
      comp <= 1.0 + 1e-6 &&
      prob >= 0 &&
      prob <= 1.0 + 1e-6;
    const hasLegacyExcess =
      algo > limits.algorithm + 1e-6 ||
      crea > limits.creativity + 1e-6 ||
      comp > limits.computerSkills + 1e-6;
    if (inLegacyBounds && hasLegacyExcess) {
      const totalOverflow =
        Math.max(0, algo - limits.algorithm) +
        Math.max(0, crea - limits.creativity) +
        Math.max(0, comp - limits.computerSkills);
      const addProb = Math.min(Math.max(0, limits.problemSolving - prob), totalOverflow);
      const remOverflow = Math.max(0, totalOverflow - addProb);
      const addComm = Math.min(Math.max(0, limits.communication - comm), remOverflow);
      algo = Math.min(limits.algorithm, algo);
      crea = Math.min(limits.creativity, crea);
      comp = Math.min(limits.computerSkills, comp);
      prob = Math.min(limits.problemSolving, Math.round((prob + addProb) * 10000) / 10000);
      comm = Math.min(limits.communication, Math.round((comm + addComm) * 10000) / 10000);
      applied = true;
    }
  }

  return {
    applied,
    scores: {
      algorithm: Math.round(Math.min(Math.max(algo, 0), limits.algorithm) * 10000) / 10000,
      creativity: Math.round(Math.min(Math.max(crea, 0), limits.creativity) * 10000) / 10000,
      communication: Math.round(Math.min(Math.max(comm, 0), limits.communication) * 10000) / 10000,
      problemSolving: Math.round(Math.min(Math.max(prob, 0), limits.problemSolving) * 10000) / 10000,
      computerSkills: Math.round(Math.min(Math.max(comp, 0), limits.computerSkills) * 10000) / 10000,
    },
  };
}

export function parseSession14DemoScores(
  raw?: string | Partial<SpckSession14DemoScores> | null,
  classId?: string | null,
  options?: { allowLegacyRebalance?: boolean }
): SpckSession14DemoScores {
  const allowLegacyRebalance = options?.allowLegacyRebalance !== false;
  let obj: any = {};
  if (typeof raw === "string" && raw.trim()) {
    try {
      obj = JSON.parse(raw);
    } catch {
      obj = {};
    }
  } else if (raw && typeof raw === "object") {
    obj = raw;
  }

  const limits = getSession14DemoLimitsForClass(classId);

  let algoInput: unknown = obj.algorithm;
  let creaInput: unknown = obj.creativity;
  let commInput: unknown = obj.communication;
  let probInput: unknown = obj.problemSolving;
  let compInput: unknown = obj.computerSkills;

  if (allowLegacyRebalance) {
    const rebalanced = rebalanceRawDemoScoresForClass4dp(
      {
        algorithm: Number(obj.algorithm),
        creativity: Number(obj.creativity),
        communication: Number(obj.communication),
        problemSolving: Number(obj.problemSolving),
        computerSkills: Number(obj.computerSkills),
      },
      classId
    );
    if (rebalanced.applied) {
      algoInput = rebalanced.scores.algorithm;
      creaInput = rebalanced.scores.creativity;
      commInput = rebalanced.scores.communication;
      probInput = rebalanced.scores.problemSolving;
      compInput = rebalanced.scores.computerSkills;
    }
  }

  const normalizeScore = (val: unknown, max: number): number => {
    const n = Number(val);
    if (!Number.isFinite(n) || n < 0) return 0;
    const clamped = Math.min(n, max);
    return Math.round(clamped * 100) / 100;
  };

  return {
    algorithm: normalizeScore(algoInput, limits.algorithm),
    creativity: normalizeScore(creaInput, limits.creativity),
    communication: normalizeScore(commInput, limits.communication),
    problemSolving: normalizeScore(probInput, limits.problemSolving),
    computerSkills: normalizeScore(compInput, limits.computerSkills),
  };
}

export function calculateDemoTotalScore(scores: SpckSession14DemoScores): number {
  const sum =
    (Number(scores.algorithm) || 0) +
    (Number(scores.creativity) || 0) +
    (Number(scores.communication) || 0) +
    (Number(scores.problemSolving) || 0) +
    (Number(scores.computerSkills) || 0);
  return Math.round(sum * 100) / 100;
}

export function formatSession14ScoreText(score: number): string {
  const rounded = Math.round((Number(score) || 0) * 100) / 100;
  return Number.isInteger(rounded) ? String(rounded) : String(Number(rounded.toFixed(2)));
}

export function syncSession14LetterScoreLines(
  letterText: string,
  demoTotalScore: number,
  competencyTotalScore: number
): string {
  if (!letterText || !letterText.trim()) return letterText;
  const demoStr = formatSession14ScoreText(demoTotalScore);
  const compStr = formatSession14ScoreText(competencyTotalScore);
  let updated = letterText.replace(
    /^([ \t]*(?:(?:[-*•+]|\d+[.)])[ \t]+)*(?:[*_`~ \t]*Điểm[*_`~ \t]+Demo)[*_`~ \t]*:[*_`~ \t]*).*$/gim,
    `$1${demoStr} điểm`
  );
  updated = updated.replace(
    /^([ \t]*(?:(?:[-*•+]|\d+[.)])[ \t]+)*(?:[*_`~ \t]*Điểm[*_`~ \t]+Năng[*_`~ \t]+lực)[*_`~ \t]*:[*_`~ \t]*).*$/gim,
    `$1${compStr} điểm`
  );
  return updated;
}

export function verifySession14LetterScoreConsistency(
  letterText: string,
  demoTotalScore: number,
  competencyTotalScore: number
): { ok: boolean; reason?: string } {
  if (!letterText || !letterText.trim()) {
    return {
      ok: false,
      reason: "Thư Learned From Mindx đang trống.",
    };
  }
  const lines = letterText.split(/\r?\n/);
  let foundDemo = false;
  let foundComp = false;
  for (const rawLine of lines) {
    const cleanLine = rawLine
      .replace(/[*_`~]/g, "")
      .replace(/^[ \t]*(?:(?:[-•+]|\d+[.)])[ \t]+)*/g, "")
      .replace(/\s+/g, " ")
      .trim();
    if (/^Điểm Demo\b/i.test(cleanLine)) {
      foundDemo = true;
      const m = cleanLine.match(/^Điểm Demo[ \t]*:[ \t]*([+-]?[0-9]+(?:[.,][0-9]+)?)/i);
      if (!m) {
        return {
          ok: false,
          reason: `Dòng Điểm Demo trong thư ("${rawLine.trim()}") không có giá trị số hợp lệ.`,
        };
      }
      const parsedDemo = Number(m[1].replace(",", "."));
      if (!Number.isFinite(parsedDemo) || Math.abs(parsedDemo - demoTotalScore) > 0.01) {
        return {
          ok: false,
          reason: `Điểm Demo trong thư (${m[1]}) không khớp với tổng điểm Demo hiện tại (${formatSession14ScoreText(demoTotalScore)}).`,
        };
      }
    }
    if (/^Điểm Năng lực\b/i.test(cleanLine)) {
      foundComp = true;
      const m = cleanLine.match(/^Điểm Năng lực[ \t]*:[ \t]*([+-]?[0-9]+(?:[.,][0-9]+)?)/i);
      if (!m) {
        return {
          ok: false,
          reason: `Dòng Điểm Năng lực trong thư ("${rawLine.trim()}") không có giá trị số hợp lệ.`,
        };
      }
      const parsedComp = Number(m[1].replace(",", "."));
      if (!Number.isFinite(parsedComp) || Math.abs(parsedComp - competencyTotalScore) > 0.01) {
        return {
          ok: false,
          reason: `Điểm Năng lực trong thư (${m[1]}) không khớp với Điểm Năng lực hiện tại (${formatSession14ScoreText(competencyTotalScore)}).`,
        };
      }
    }
  }
  if (!foundDemo || !foundComp) {
    return {
      ok: false,
      reason: "Thư Learned From Mindx thiếu dòng 'Điểm Demo:' hoặc 'Điểm Năng lực:'.",
    };
  }
  return { ok: true };
}

export function computeSession14EvalHash(record: {
  classId: string;
  studentId: string;
  competencyJson?: string;
  competencyTotalScore?: number;
  demoScoresJson?: string;
  demoTotalScore?: number;
  learnedFromMindx?: string;
  suggestionsFromMindx?: string;
  futureDirection?: string;
  awardRanking?: string;
  awardRankGrade?: number | null;
}): string {
  const comp = parseSession14CompetencyScores(record.competencyJson);
  const compTotal = calculateCompetencyAverageScore(comp, record.classId);
  const demo = parseSession14DemoScores(record.demoScoresJson, record.classId);
  const demoTotal = calculateDemoTotalScore(demo);
  const cleanAward = String(record.awardRanking || "").trim();
  const hasExplicitGrade =
    record.awardRankGrade !== undefined &&
    record.awardRankGrade !== null &&
    Number.isFinite(Number(record.awardRankGrade));
  const payload = JSON.stringify({
    v: "SESSION14_EVAL_V290",
    classId: String(record.classId || "").trim().toUpperCase(),
    studentId: String(record.studentId || "").trim(),
    competency: comp,
    competencyTotalScore: compTotal,
    demoScores: demo,
    demoTotalScore: demoTotal,
    learnedFromMindx: String(record.learnedFromMindx || "").trim(),
    suggestionsFromMindx: String(record.suggestionsFromMindx || "").trim(),
    futureDirection: String(record.futureDirection || "").trim(),
    ...(cleanAward ? { awardRanking: cleanAward } : {}),
    ...(hasExplicitGrade
      ? {
          awardRankGrade: Math.min(
            5,
            Math.max(0, Math.round(Number(record.awardRankGrade)))
          ),
        }
      : {}),
  });
  return calculateSha256(payload);
}

/**
 * Resolves the LMS numeric rank grade (`0..5`) for Robotics Session 14 Column 2 ("Xếp hạng học viên trên lớp"):
 * `1` = Giải Nhất, `2` = Giải Nhì, `3` = Giải Ba, `5` = Hoàn thành / Khuyến khích, `0` = Vắng mặt.
 */
export function resolveRoboticsAwardRankGrade(params: {
  manualGrade?: number | null;
  isAbsent?: boolean;
  awardRank?: number | null;
  demoTotalScore?: number | null;
  awardRankingText?: string | null;
}): number {
  if (
    params.manualGrade !== undefined &&
    params.manualGrade !== null &&
    Number.isFinite(Number(params.manualGrade))
  ) {
    return Math.min(5, Math.max(0, Math.round(Number(params.manualGrade))));
  }
  const demoTotal = Number(params.demoTotalScore || 0);
  if (params.isAbsent && demoTotal <= 0) {
    return 0;
  }
  if (params.awardRank === 1) return 1;
  if (params.awardRank === 2) return 2;
  if (params.awardRank === 3) return 3;
  const text = String(params.awardRankingText || "").trim();
  if (text) {
    if (/(?:^|\b)(?:đồng\s*)?giải\s*nhất\b/i.test(text)) return 1;
    if (/(?:^|\b)(?:đồng\s*)?giải\s*nhì\b/i.test(text)) return 2;
    if (/(?:^|\b)(?:đồng\s*)?giải\s*ba\b/i.test(text)) return 3;
    if (/\bvắng\b/i.test(text) && demoTotal <= 0) return 0;
  }
  return 5;
}

function escapeRoboticsHtml(raw: string): string {
  return String(raw || "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function formatRoboticsInlineMarkdownToHtml(raw: string): string {
  const escaped = escapeRoboticsHtml(raw.trim());
  return escaped.replace(/\*\*([^*\n]+)\*\*/g, "<strong>$1</strong>");
}

/**
 * Formats the Robotics Session 14 "Xếp hạng học viên trên lớp" rich-text HTML for MindX LMS Area `665e8440181e0e47f6c654c1`.
 * Preserves teacher's 3-bullet comment if already written; otherwise appends 3 grounded Demo bullets
 * below the concise award label without changing what is stored in `session14EvalRepo`.
 */
export function formatRoboticsAwardRankingHtmlForLms(params: {
  classId?: string | null;
  awardRanking?: string | null;
  demoScores?: Partial<SpckSession14DemoScores> | null;
  demoTotalScore?: number | null;
  demoJudgeNote?: string | null;
  awardLabel?: string | null;
}): string {
  const cleanAward = String(params.awardRanking || "").trim();
  const cleanLabel = String(params.awardLabel || "").trim();
  const demoTotal = Number(params.demoTotalScore || 0);
  const judgeNote = String(params.demoJudgeNote || "").trim();

  if (!cleanAward && demoTotal <= 0 && !judgeNote) {
    return "";
  }

  const lines = cleanAward
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  const bulletLines = lines.filter((line) => /^[-•+]/.test(line));
  const hasExplicitThreeBullets =
    /điểm\s*mạnh/i.test(cleanAward) &&
    (/điểm\s*cần\s*cải\s*thiện/i.test(cleanAward) || /cần\s*cải\s*thiện/i.test(cleanAward)) &&
    (/lời\s*khuyên/i.test(cleanAward) || bulletLines.length >= 3);

  if (hasExplicitThreeBullets || bulletLines.length >= 3) {
    return lines.map((line) => `<p>${formatRoboticsInlineMarkdownToHtml(line)}</p>`).join("");
  }

  const demo = params.demoScores || {};
  const isLego = isLegoRoboticsClassCode(params.classId);
  const limits = isLego
    ? SESSION14_DEMO_LIMITS_LEGO_ROBOTICS
    : SESSION14_DEMO_LIMITS_ROBOTICS;
  const criteria = isLego
    ? [
        {
          name: "Tư duy máy tính, tư duy thuật toán",
          score: Number(demo.algorithm || 0),
          max: limits.algorithm,
        },
        {
          name: "Tư duy sáng tạo mô hình",
          score: Number(demo.creativity || 0),
          max: limits.creativity,
        },
        {
          name: "Kỹ năng giao tiếp, hợp tác",
          score: Number(demo.communication || 0),
          max: limits.communication,
        },
        {
          name: "Kỹ năng giải quyết vấn đề",
          score: Number(demo.problemSolving || 0),
          max: limits.problemSolving,
        },
        {
          name: "Kỹ năng sử dụng công nghệ",
          score: Number(demo.computerSkills || 0),
          max: limits.computerSkills,
        },
      ]
    : [
        {
          name: "Tư duy máy tính & thuật toán",
          score: Number(demo.algorithm || 0),
          max: limits.algorithm,
        },
        {
          name: "Tư duy sáng tạo mô hình",
          score: Number(demo.creativity || 0),
          max: limits.creativity,
        },
        {
          name: "Kỹ năng thuyết trình & giao tiếp",
          score: Number(demo.communication || 0),
          max: limits.communication,
        },
        {
          name: "Kỹ năng sử dụng công cụ lập trình Robot",
          score: Number(demo.computerSkills || 0),
          max: limits.computerSkills,
        },
        {
          name: "Kỹ năng giải quyết vấn đề",
          score: Number(demo.problemSolving || 0),
          max: limits.problemSolving,
        },
      ];

  const strengths = criteria
    .filter((c) => c.max > 0 && c.score / c.max >= 0.8)
    .map((c) => `${c.name} (${c.score}/${c.max})`);
  const improvements = criteria
    .filter((c) => c.max > 0 && c.score / c.max < 0.8)
    .map((c) => `${c.name} (${c.score}/${c.max})`);

  const headingText = cleanAward || (cleanLabel ? `${cleanLabel} (${demoTotal.toFixed(2)}/5.0 điểm)` : "");
  const strengthText =
    strengths.length > 0
      ? `Học viên đạt kết quả nổi bật ở các tiêu chí ${strengths.join(", ")}${
          judgeNote ? `; nhận xét tại buổi Demo: ${judgeNote}` : ""
        }.`
      : judgeNote
      ? `Học viên đã hoàn thành phần trình bày Demo cuối khóa; ghi nhận từ BGK: ${judgeNote}.`
      : `Học viên đã tham gia báo cáo sản phẩm cuối khóa với tổng điểm Demo ${demoTotal.toFixed(2)}/5.0.`;

  const improvementText =
    improvements.length > 0
      ? `Cần tiếp tục rèn luyện thêm ở các tiêu chí chưa đạt tối đa gồm ${improvements.join(", ")}.`
      : `Cần duy trì sự bình tĩnh và tối ưu thời gian khi thuyết trình sản phẩm trước hội đồng giám khảo.`;

  const adviceText =
    improvements.length > 0
      ? `Con hãy ôn tập kỹ cơ cấu lắp ráp, khối lệnh điều khiển Robot và tập thuyết trình trôi chảy hơn cho các khóa Robotics tiếp theo.`
      : `Con hãy tiếp tục phát huy tinh thần sáng tạo, thử thách bản thân với các dự án và cuộc thi Robotics nâng cao.`;

  const parts: string[] = [];
  if (headingText) {
    parts.push(
      `<p><strong>Danh hiệu đạt được:</strong> ${formatRoboticsInlineMarkdownToHtml(headingText)}</p>`
    );
  }
  parts.push(`<p>- <strong>Điểm mạnh của học viên:</strong> ${escapeRoboticsHtml(strengthText)}</p>`);
  parts.push(`<p>- <strong>Điểm cần cải thiện:</strong> ${escapeRoboticsHtml(improvementText)}</p>`);
  parts.push(`<p>- <strong>Lời khuyên:</strong> ${escapeRoboticsHtml(adviceText)}</p>`);
  return parts.join("");
}

export function verifySession14EvalIntegrity(
  record?: SpckSession14EvaluationRecord | null
): boolean {
  if (!record || !record.contentHash) return false;
  return computeSession14EvalHash(record) === record.contentHash;
}

export const session14EvalRepo = {
  findOne(classId: string, studentId: string): SpckSession14EvaluationRecord | undefined {
    const db = getDb();
    return db
      .prepare(
        `SELECT * FROM spck_session14_evaluations WHERE classId = ? AND studentId = ?`
      )
      .get(classId.trim().toUpperCase(), studentId.trim()) as
      | SpckSession14EvaluationRecord
      | undefined;
  },

  findByClass(classId: string): SpckSession14EvaluationRecord[] {
    const db = getDb();
    return db
      .prepare(
        `SELECT * FROM spck_session14_evaluations WHERE classId = ? ORDER BY id ASC`
      )
      .all(classId.trim().toUpperCase()) as SpckSession14EvaluationRecord[];
  },

  getOrInit(classId: string, studentId: string): SpckSession14EvaluationRecord {
    const normalizedClassId = classId.trim().toUpperCase();
    const normalizedStudentId = studentId.trim();
    const existing = this.findOne(normalizedClassId, normalizedStudentId);
    if (existing) {
      return existing;
    }

    const db = getDb();
    const defaultComp = DEFAULT_SESSION14_COMPETENCY_SCORES;
    const defaultCompTotal = calculateCompetencyAverageScore(defaultComp, normalizedClassId);
    const defaultDemo = DEFAULT_SESSION14_DEMO_SCORES;
    const defaultDemoTotal = calculateDemoTotalScore(defaultDemo);

    db.prepare(
      `INSERT INTO spck_session14_evaluations (
        classId, studentId, competencyJson, competencyTotalScore, competencySourceJson,
        demoScoresJson, demoTotalScore, demoRawTotalScore, demoSourcePath, demoJudgeNote,
        learnedFromMindx, suggestionsFromMindx, futureDirection,
        quickTagsJson, teacherNote, draftVersion, status, contentHash
      ) VALUES (?, ?, ?, ?, '{}', ?, ?, 0.0, '', '', '', '', '', '[]', '', 1, 'DRAFT', '')`
    ).run(
      normalizedClassId,
      normalizedStudentId,
      JSON.stringify(defaultComp),
      defaultCompTotal,
      JSON.stringify(defaultDemo),
      defaultDemoTotal
    );

    return this.findOne(normalizedClassId, normalizedStudentId)!;
  },

  saveDraft(params: {
    classId: string;
    studentId: string;
    expectedVersion?: number;
    expectedStatus?: string;
    expectedContentHash?: string;
    expectedVerifiedAt?: string | null;
    requireExplicitOverwriteForLocked?: boolean;
    competencyScores?: Partial<SpckSession14CompetencyScores> | string;
    competencySource?: Record<string, unknown> | string;
    demoScores?: Partial<SpckSession14DemoScores> | string;
    demoRawTotalScore?: number;
    demoSourcePath?: string;
    demoJudgeNote?: string;
    learnedFromMindx?: string;
    suggestionsFromMindx?: string;
    futureDirection?: string;
    awardRanking?: string;
    awardRankGrade?: number | null;
    quickTags?: string[] | string;
    teacherNote?: string;
    forceDemote?: boolean;
  }): {
    success: boolean;
    conflict?: boolean;
    currentVersion?: number;
    record: SpckSession14EvaluationRecord;
  } {
    const normalizedClassId = params.classId.trim().toUpperCase();
    const normalizedStudentId = params.studentId.trim();
    const db = getDb();

    return runImmediateTransaction(db, () => {
      const current = this.getOrInit(normalizedClassId, normalizedStudentId);

      const isLockedStatus = current.status === "APPROVED" || current.status === "VERIFIED";
      const enforceExplicitOverwriteGuard =
        params.requireExplicitOverwriteForLocked === true ||
        params.forceDemote === false ||
        params.expectedStatus !== undefined ||
        params.expectedContentHash !== undefined ||
        params.expectedVerifiedAt !== undefined;

      if (
        (params.expectedVersion !== undefined &&
          Number.isFinite(params.expectedVersion) &&
          Number(params.expectedVersion) !== current.draftVersion) ||
        (params.expectedStatus !== undefined && current.status !== params.expectedStatus) ||
        (params.expectedContentHash !== undefined &&
          (current.contentHash ?? "") !== params.expectedContentHash) ||
        (params.expectedVerifiedAt !== undefined &&
          (current.verifiedAt ?? null) !== params.expectedVerifiedAt) ||
        (current.status as string) === "SAVING" ||
        (enforceExplicitOverwriteGuard && isLockedStatus && params.forceDemote !== true)
      ) {
        return {
          success: false,
          conflict: true,
          currentVersion: current.draftVersion,
          record: current,
        };
      }

      const currentComp = parseSession14CompetencyScores(current.competencyJson);
      const nextComp =
        params.competencyScores !== undefined
          ? parseSession14CompetencyScores(
              typeof params.competencyScores === "string"
                ? params.competencyScores
                : { ...currentComp, ...params.competencyScores }
            )
          : currentComp;
      const nextCompJson = JSON.stringify(nextComp);
      const nextCompTotal = calculateCompetencyAverageScore(nextComp, normalizedClassId);
      const nextCompSourceJson =
        params.competencySource !== undefined
          ? typeof params.competencySource === "string"
            ? params.competencySource
            : JSON.stringify(params.competencySource || {})
          : nextCompJson !== current.competencyJson
          ? JSON.stringify({ source: "MANUAL_TEACHER_EDIT" })
          : current.competencySourceJson || "{}";

      const currentDemo = parseSession14DemoScores(current.demoScoresJson, normalizedClassId);
      let allowRebalanceOnParam = true;
      if (params.demoScores !== undefined && typeof params.demoScores === "object" && params.demoScores !== null) {
        const paramKeys = Object.keys(params.demoScores).filter(
          (k) => (params.demoScores as Record<string, unknown>)[k] !== undefined
        );
        if (paramKeys.length < 5) {
          allowRebalanceOnParam = false;
        } else {
          let rawCurObj: Record<string, unknown> = {};
          try {
            rawCurObj = JSON.parse(current.demoScoresJson || "{}");
          } catch {
            rawCurObj = {};
          }
          const limits = getSession14DemoLimitsForClass(normalizedClassId);
          const curHadNoExcess =
            Number(rawCurObj.algorithm || 0) <= limits.algorithm + 1e-6 &&
            Number(rawCurObj.creativity || 0) <= limits.creativity + 1e-6 &&
            Number(rawCurObj.communication || 0) <= limits.communication + 1e-6 &&
            Number(rawCurObj.problemSolving || 0) <= limits.problemSolving + 1e-6 &&
            Number(rawCurObj.computerSkills || 0) <= limits.computerSkills + 1e-6;
          const curSum =
            Number(rawCurObj.algorithm || 0) +
            Number(rawCurObj.creativity || 0) +
            Number(rawCurObj.communication || 0) +
            Number(rawCurObj.problemSolving || 0) +
            Number(rawCurObj.computerSkills || 0);
          if (curSum > 0 && curHadNoExcess) {
            allowRebalanceOnParam = false;
          }
        }
      }
      const nextDemo =
        params.demoScores !== undefined
          ? parseSession14DemoScores(
              typeof params.demoScores === "string"
                ? params.demoScores
                : { ...currentDemo, ...params.demoScores },
              normalizedClassId,
              { allowLegacyRebalance: allowRebalanceOnParam }
            )
          : currentDemo;
      const nextDemoJson = JSON.stringify(nextDemo);
      const nextDemoTotal = calculateDemoTotalScore(nextDemo);
      const existingRawTotal = Number(current.demoRawTotalScore || 0);
      const nextDemoRawTotal =
        params.demoRawTotalScore !== undefined && Number.isFinite(Number(params.demoRawTotalScore))
          ? Math.max(0, Math.round(Number(params.demoRawTotalScore) * 1000) / 1000)
          : nextDemoJson !== JSON.stringify(currentDemo)
          ? nextDemoTotal
          : existingRawTotal > 0
          ? existingRawTotal
          : nextDemoTotal;

      const nextSourcePath =
        params.demoSourcePath !== undefined ? params.demoSourcePath : current.demoSourcePath;
      const nextJudgeNote =
        params.demoJudgeNote !== undefined ? params.demoJudgeNote : current.demoJudgeNote;
      const rawLearned =
        params.learnedFromMindx !== undefined
          ? params.learnedFromMindx
          : current.learnedFromMindx;
      const shouldAutoSyncLetterScores =
        params.learnedFromMindx === undefined ||
        params.demoScores !== undefined ||
        params.competencyScores !== undefined;
      const nextLearned = shouldAutoSyncLetterScores
        ? syncSession14LetterScoreLines(rawLearned, nextDemoTotal, nextCompTotal)
        : rawLearned;
      const nextSuggestions =
        params.suggestionsFromMindx !== undefined
          ? params.suggestionsFromMindx
          : current.suggestionsFromMindx;
      const nextFuture =
        params.futureDirection !== undefined ? params.futureDirection : current.futureDirection;
      const nextAwardRanking =
        params.awardRanking !== undefined ? params.awardRanking : current.awardRanking || "";
      const curAwardRankGrade =
        current.awardRankGrade !== undefined && current.awardRankGrade !== null
          ? Number(current.awardRankGrade)
          : null;
      const nextAwardRankGrade =
        params.awardRankGrade === undefined
          ? curAwardRankGrade
          : params.awardRankGrade === null || !Number.isFinite(Number(params.awardRankGrade))
          ? null
          : Math.min(5, Math.max(0, Math.round(Number(params.awardRankGrade))));
      const nextTagsJson =
        params.quickTags !== undefined
          ? typeof params.quickTags === "string"
            ? params.quickTags
            : JSON.stringify(params.quickTags)
          : current.quickTagsJson;
      const nextNote =
        params.teacherNote !== undefined ? params.teacherNote : current.teacherNote;

      const candidateHash = computeSession14EvalHash({
        classId: normalizedClassId,
        studentId: normalizedStudentId,
        competencyJson: nextCompJson,
        competencyTotalScore: nextCompTotal,
        demoScoresJson: nextDemoJson,
        demoTotalScore: nextDemoTotal,
        learnedFromMindx: nextLearned,
        suggestionsFromMindx: nextSuggestions,
        futureDirection: nextFuture,
        awardRanking: nextAwardRanking,
        awardRankGrade: nextAwardRankGrade,
      });

      const contentChangedFromApproved =
        Boolean(current.contentHash) && current.contentHash !== candidateHash;
      const contentChangedFromCurrent =
        nextCompJson !== current.competencyJson ||
        nextCompSourceJson !== (current.competencySourceJson || "{}") ||
        nextDemoJson !== current.demoScoresJson ||
        Math.abs(nextDemoRawTotal - existingRawTotal) > 1e-6 ||
        nextSourcePath !== current.demoSourcePath ||
        nextJudgeNote !== current.demoJudgeNote ||
        nextLearned !== current.learnedFromMindx ||
        nextSuggestions !== current.suggestionsFromMindx ||
        nextFuture !== current.futureDirection ||
        nextAwardRanking !== (current.awardRanking || "") ||
        nextAwardRankGrade !== curAwardRankGrade ||
        nextTagsJson !== current.quickTagsJson ||
        nextNote !== current.teacherNote;

      let nextStatus = current.status;
      let nextHash = current.contentHash;
      let nextVerifiedAt = current.verifiedAt ?? null;

      if (contentChangedFromApproved || contentChangedFromCurrent) {
        const hasAnyText = Boolean(
          nextLearned.trim() ||
            nextSuggestions.trim() ||
            nextFuture.trim() ||
            nextAwardRanking.trim() ||
            nextAwardRankGrade !== null ||
            nextDemoTotal > 0
        );
        if (current.status === "APPROVED" || current.status === "VERIFIED") {
          nextStatus = "WAITING_APPROVAL";
          nextHash = "";
          nextVerifiedAt = null;
        } else if (current.status === "DRAFT" && hasAnyText) {
          nextStatus = "WAITING_APPROVAL";
        } else if (current.status === "FAILED") {
          nextStatus = "WAITING_APPROVAL";
        }
      } else if (
        params.forceDemote &&
        (current.status === "APPROVED" || current.status === "VERIFIED")
      ) {
        nextStatus = "WAITING_APPROVAL";
        nextHash = "";
        nextVerifiedAt = null;
      }

      const statusDemoted =
        (current.status === "APPROVED" || current.status === "VERIFIED") &&
        nextStatus === "WAITING_APPROVAL";
      const nextVersion =
        contentChangedFromCurrent || statusDemoted
          ? current.draftVersion + 1
          : current.draftVersion;

      if (
        current.status === "VERIFIED" &&
        !contentChangedFromApproved &&
        !contentChangedFromCurrent &&
        nextStatus === "VERIFIED" &&
        nextHash === current.contentHash &&
        !current.errorMessage
      ) {
        return {
          success: true,
          record: current,
        };
      }

      const updateRes = db.prepare(
        `UPDATE spck_session14_evaluations
         SET competencyJson = ?,
             competencyTotalScore = ?,
             competencySourceJson = ?,
             demoScoresJson = ?,
             demoTotalScore = ?,
             demoRawTotalScore = ?,
             demoSourcePath = ?,
             demoJudgeNote = ?,
             learnedFromMindx = ?,
             suggestionsFromMindx = ?,
             futureDirection = ?,
             awardRanking = ?,
             awardRankGrade = ?,
             quickTagsJson = ?,
             teacherNote = ?,
             draftVersion = ?,
             status = ?,
             contentHash = ?,
             verifiedAt = ?,
             errorMessage = NULL,
             updatedAt = datetime('now', 'localtime')
         WHERE classId = ? AND studentId = ?
           AND draftVersion = ?
           AND status = ?
           AND COALESCE(contentHash, '') = ?`
      ).run(
        nextCompJson,
        nextCompTotal,
        nextCompSourceJson,
        nextDemoJson,
        nextDemoTotal,
        nextDemoRawTotal,
        nextSourcePath,
        nextJudgeNote,
        nextLearned,
        nextSuggestions,
        nextFuture,
        nextAwardRanking,
        nextAwardRankGrade,
        nextTagsJson,
        nextNote,
        nextVersion,
        nextStatus,
        nextHash,
        nextVerifiedAt,
        normalizedClassId,
        normalizedStudentId,
        current.draftVersion,
        current.status,
        current.contentHash ?? ""
      );

      if (updateRes.changes !== 1) {
        const fresh = this.findOne(normalizedClassId, normalizedStudentId) || current;
        return {
          success: false,
          conflict: true,
          currentVersion: fresh.draftVersion,
          record: fresh,
        };
      }

      return {
        success: true,
        record: this.findOne(normalizedClassId, normalizedStudentId)!,
      };
    });
  },

  approveDraft(
    classId: string,
    studentId: string,
    expectedVersion?: number
  ): {
    success: boolean;
    conflict?: boolean;
    currentVersion?: number;
    error?: string;
    record: SpckSession14EvaluationRecord;
  } {
    const normalizedClassId = classId.trim().toUpperCase();
    const normalizedStudentId = studentId.trim();
    const db = getDb();

    return runImmediateTransaction(db, () => {
      const current = this.getOrInit(normalizedClassId, normalizedStudentId);

      if (
        expectedVersion !== undefined &&
        Number.isFinite(expectedVersion) &&
        Number(expectedVersion) !== current.draftVersion
      ) {
        return {
          success: false,
          conflict: true,
          currentVersion: current.draftVersion,
          error: `Bản nháp đánh giá Buổi 14 của học viên ${normalizedStudentId} đã thay đổi (version=${current.draftVersion}).`,
          record: current,
        };
      }

      if (!current.learnedFromMindx.trim()) {
        return {
          success: false,
          error: `Thiếu nội dung "Learned From Mindx" cho học viên ${normalizedStudentId}.`,
          record: current,
        };
      }
      if (!current.suggestionsFromMindx.trim()) {
        return {
          success: false,
          error: `Thiếu nội dung "Suggestions From Mindx" cho học viên ${normalizedStudentId}.`,
          record: current,
        };
      }
      if (!current.futureDirection.trim()) {
        return {
          success: false,
          error: `Thiếu nội dung "Future Direction" cho học viên ${normalizedStudentId}.`,
          record: current,
        };
      }

      const comp = parseSession14CompetencyScores(current.competencyJson);
      const compTotal = calculateCompetencyAverageScore(comp, normalizedClassId);
      const demo = parseSession14DemoScores(current.demoScoresJson, normalizedClassId);
      const demoTotal = calculateDemoTotalScore(demo);

      const scoreConsistency = verifySession14LetterScoreConsistency(
        current.learnedFromMindx,
        demoTotal,
        compTotal
      );
      if (!scoreConsistency.ok) {
        return {
          success: false,
          error: scoreConsistency.reason,
          record: current,
        };
      }

      const hash = computeSession14EvalHash({
        classId: normalizedClassId,
        studentId: normalizedStudentId,
        competencyJson: JSON.stringify(comp),
        competencyTotalScore: compTotal,
        demoScoresJson: JSON.stringify(demo),
        demoTotalScore: demoTotal,
        learnedFromMindx: current.learnedFromMindx,
        suggestionsFromMindx: current.suggestionsFromMindx,
        futureDirection: current.futureDirection,
        awardRanking: current.awardRanking,
        awardRankGrade: current.awardRankGrade ?? null,
      });

      const appUpdateRes = db.prepare(
        `UPDATE spck_session14_evaluations
         SET competencyJson = ?,
             competencyTotalScore = ?,
             demoScoresJson = ?,
             demoTotalScore = ?,
             draftVersion = draftVersion + 1,
             status = 'APPROVED',
             contentHash = ?,
             errorMessage = NULL,
             updatedAt = datetime('now', 'localtime')
         WHERE classId = ? AND studentId = ? AND draftVersion = ?`
      ).run(
        JSON.stringify(comp),
        compTotal,
        JSON.stringify(demo),
        demoTotal,
        hash,
        normalizedClassId,
        normalizedStudentId,
        current.draftVersion
      );

      if (appUpdateRes.changes !== 1) {
        const fresh = this.findOne(normalizedClassId, normalizedStudentId) || current;
        return {
          success: false,
          conflict: true,
          currentVersion: fresh.draftVersion,
          error: `Bản nháp đánh giá Buổi 14 của học viên ${normalizedStudentId} đã thay đổi đồng thời (version=${fresh.draftVersion}).`,
          record: fresh,
        };
      }

      return {
        success: true,
        record: this.findOne(normalizedClassId, normalizedStudentId)!,
      };
    });
  },

  markVerified(
    classId: string,
    studentId: string,
    expectedHash: string
  ): SpckSession14EvaluationRecord {
    const normalizedClassId = classId.trim().toUpperCase();
    const normalizedStudentId = studentId.trim();
    const db = getDb();

    return runImmediateTransaction(db, () => {
      const current = this.getOrInit(normalizedClassId, normalizedStudentId);
      const currentHash = computeSession14EvalHash(current);

      if (!expectedHash || currentHash !== expectedHash) {
        throw new Error(
          `[session14EvalRepo.markVerified] Sai lệch mã băm nội dung Buổi 14 của học viên ${normalizedStudentId}. Đã chặn đánh dấu VERIFIED.`
        );
      }

      const verUpdateRes = db.prepare(
        `UPDATE spck_session14_evaluations
         SET status = 'VERIFIED',
             draftVersion = draftVersion + 1,
             contentHash = ?,
             verifiedAt = datetime('now', 'localtime'),
             errorMessage = NULL,
             updatedAt = datetime('now', 'localtime')
         WHERE classId = ? AND studentId = ? AND draftVersion = ?`
      ).run(expectedHash, normalizedClassId, normalizedStudentId, current.draftVersion);

      if (verUpdateRes.changes !== 1) {
        throw new Error(
          `[session14EvalRepo.markVerified] Phát hiện xung đột phiên bản đồng thời khi đánh dấu VERIFIED cho học viên ${normalizedStudentId}.`
        );
      }

      return this.findOne(normalizedClassId, normalizedStudentId)!;
    });
  },

  markFailed(
    classId: string,
    studentId: string,
    errorMessage: string,
    expectedCas?: { expectedHash?: string; expectedDraftVersion?: number }
  ): SpckSession14EvaluationRecord {
    const normalizedClassId = classId.trim().toUpperCase();
    const normalizedStudentId = studentId.trim();
    const db = getDb();
    return runImmediateTransaction(db, () => {
      const current = this.getOrInit(normalizedClassId, normalizedStudentId);
      if (expectedCas) {
        if (
          expectedCas.expectedDraftVersion !== undefined &&
          Number(current.draftVersion) !== Number(expectedCas.expectedDraftVersion)
        ) {
          return current;
        }
        if (
          expectedCas.expectedHash &&
          computeSession14EvalHash(current) !== expectedCas.expectedHash
        ) {
          return current;
        }
      }
      db.prepare(
        `UPDATE spck_session14_evaluations
         SET status = 'FAILED',
             errorMessage = ?,
             updatedAt = datetime('now', 'localtime')
         WHERE classId = ? AND studentId = ? AND draftVersion = ?`
      ).run(errorMessage, normalizedClassId, normalizedStudentId, current.draftVersion);
      return this.findOne(normalizedClassId, normalizedStudentId)!;
    });
  },

  demoteToWaitingApproval(
    classId: string,
    studentId: string,
    reason: string
  ): SpckSession14EvaluationRecord {
    const normalizedClassId = classId.trim().toUpperCase();
    const normalizedStudentId = studentId.trim();
    this.getOrInit(normalizedClassId, normalizedStudentId);
    const db = getDb();
    db.prepare(
      `UPDATE spck_session14_evaluations
       SET status = 'WAITING_APPROVAL',
           contentHash = '',
           errorMessage = ?,
           updatedAt = datetime('now', 'localtime')
       WHERE classId = ? AND studentId = ?`
    ).run(reason, normalizedClassId, normalizedStudentId);
    return this.findOne(normalizedClassId, normalizedStudentId)!;
  },
};

export interface Session14ClassSummaryRecord {
  classId: string;
  title: string;
  bodyText: string;
  summaryHtml: string;
  isEditedByTeacher: number;
  draftVersion?: number;
  status: "DRAFT" | "APPROVED" | "VERIFIED" | "FAILED";
  contentHash: string;
  verifiedAt?: string | null;
  errorMessage?: string | null;
  updatedAt?: string;
}

export type Session14AwardTier = "FIRST" | "SECOND" | "THIRD" | "COMPLETED" | "UNSCORED";

export interface Session14AwardRankItem {
  studentId: string;
  fullName: string;
  rawTotalScore3dp: number;
  displayTotalScore2dp: number;
  rawScoreText: string;
  awardRank: number | null;
  awardTier: Session14AwardTier;
  isTiedAward: boolean;
  awardLabel: string;
  awardBadge: string;
  projectTitle: string;
}

export function formatRawDemoScore3dp(score: number): string {
  const n = Number(score);
  if (!Number.isFinite(n) || n <= 0) return "0.00";
  const r3 = Math.round(n * 1000) / 1000;
  const r2 = Math.round(r3 * 100) / 100;
  if (Math.abs(r3 - r2) > 1e-6) {
    return r3.toFixed(3);
  }
  return r2.toFixed(2);
}

export function computeSession14AwardRankingsPure(
  students: Array<{
    studentId: string;
    fullName: string;
    rawTotalScore3dp?: number | null;
    demoRawTotalScore?: number | null;
    demoTotalScore?: number | null;
    projectTitle?: string | null;
  }>
): Session14AwardRankItem[] {
  const normalizedInput = (students || []).map((stu) => {
    const rawCandidate =
      typeof stu.rawTotalScore3dp === "number" &&
      Number.isFinite(stu.rawTotalScore3dp) &&
      stu.rawTotalScore3dp > 0
        ? stu.rawTotalScore3dp
        : typeof stu.demoRawTotalScore === "number" &&
          Number.isFinite(stu.demoRawTotalScore) &&
          stu.demoRawTotalScore > 0
        ? stu.demoRawTotalScore
        : Number(stu.demoTotalScore || 0);
    const scoreMillis =
      Number.isFinite(rawCandidate) && rawCandidate > 0 ? Math.round(rawCandidate * 1000) : 0;
    const raw3dp = scoreMillis / 1000;
    const disp2dp = Math.round(raw3dp * 100) / 100;
    return {
      studentId: String(stu.studentId || "").trim(),
      fullName: String(stu.fullName || "").trim(),
      scoreMillis,
      rawTotalScore3dp: raw3dp,
      displayTotalScore2dp: disp2dp,
      rawScoreText: formatRawDemoScore3dp(raw3dp),
      projectTitle: stripSpckSessionSuffix(stu.projectTitle || ""),
    };
  });

  // Group distinct positive 3dp score buckets descending (Dense Rank 1, 2, 3, >=4)
  const distinctMillis = Array.from(
    new Set(normalizedInput.filter((x) => x.scoreMillis > 0).map((x) => x.scoreMillis))
  ).sort((a, b) => b - a);

  const countByMillis = new Map<number, number>();
  for (const item of normalizedInput) {
    if (item.scoreMillis > 0) {
      countByMillis.set(item.scoreMillis, (countByMillis.get(item.scoreMillis) || 0) + 1);
    }
  }
  const rankByMillis = new Map<number, number>();
  distinctMillis.forEach((ms, idx) => {
    rankByMillis.set(ms, idx + 1);
  });

  return normalizedInput
    .map((item) => {
      if (item.scoreMillis <= 0) {
        return {
          studentId: item.studentId,
          fullName: item.fullName,
          rawTotalScore3dp: 0,
          displayTotalScore2dp: 0,
          rawScoreText: "0.00",
          awardRank: null,
          awardTier: "UNSCORED" as Session14AwardTier,
          isTiedAward: false,
          awardLabel: "",
          awardBadge: "",
          projectTitle: item.projectTitle,
        };
      }
      const rank = rankByMillis.get(item.scoreMillis) || 4;
      const count = countByMillis.get(item.scoreMillis) || 1;
      const tied = count > 1 && rank <= 3;

      let awardTier: Session14AwardTier = "COMPLETED";
      let awardLabel = "Hoàn thành dự án cuối khóa";
      let awardBadge = "👏 Hoàn thành";
      if (rank === 1) {
        awardTier = "FIRST";
        awardLabel = tied ? "Đồng Giải Nhất" : "Giải Nhất";
        awardBadge = `🥇 ${awardLabel}`;
      } else if (rank === 2) {
        awardTier = "SECOND";
        awardLabel = tied ? "Đồng Giải Nhì" : "Giải Nhì";
        awardBadge = `🥈 ${awardLabel}`;
      } else if (rank === 3) {
        awardTier = "THIRD";
        awardLabel = tied ? "Đồng Giải Ba" : "Giải Ba";
        awardBadge = `🥉 ${awardLabel}`;
      }

      return {
        studentId: item.studentId,
        fullName: item.fullName,
        rawTotalScore3dp: item.rawTotalScore3dp,
        displayTotalScore2dp: item.displayTotalScore2dp,
        rawScoreText: item.rawScoreText,
        awardRank: rank,
        awardTier,
        isTiedAward: tied,
        awardLabel,
        awardBadge,
        projectTitle: item.projectTitle,
      };
    })
    .sort((a, b) => {
      if (a.awardRank === null && b.awardRank !== null) return 1;
      if (a.awardRank !== null && b.awardRank === null) return -1;
      if (b.rawTotalScore3dp !== a.rawTotalScore3dp) {
        return b.rawTotalScore3dp - a.rawTotalScore3dp;
      }
      return a.fullName.localeCompare(b.fullName, "vi");
    });
}

export class Session14SummaryVersionConflictError extends Error {
  public readonly latestRecord: Session14ClassSummaryRecord | null;
  public readonly expectedVersion: number;
  public readonly actualVersion: number;

  constructor(
    message: string,
    opts: {
      latestRecord: Session14ClassSummaryRecord | null;
      expectedVersion: number;
      actualVersion: number;
    }
  ) {
    super(message);
    this.name = "Session14SummaryVersionConflictError";
    this.latestRecord = opts.latestRecord;
    this.expectedVersion = opts.expectedVersion;
    this.actualVersion = opts.actualVersion;
  }
}

export const session14ClassSummaryRepo = {
  findOne(classId: string): Session14ClassSummaryRecord | undefined {
    const normalized = String(classId || "").trim().toUpperCase();
    if (!normalized) return undefined;
    const db = getDb();
    return db
      .prepare(`SELECT * FROM spck_session14_class_summaries WHERE classId = ?`)
      .get(normalized) as Session14ClassSummaryRecord | undefined;
  },

  saveAutoGenerated(params: {
    classId: string;
    title: string;
    bodyText: string;
    summaryHtml: string;
    forceOverwriteEdited?: boolean;
    expectedVersion?: number;
  }): Session14ClassSummaryRecord {
    const normalized = String(params.classId || "").trim().toUpperCase();
    const db = getDb();
    return runImmediateTransaction(db, () => {
      const existing = this.findOne(normalized);
      if (params.expectedVersion !== undefined) {
        const expectedVer = Number(params.expectedVersion);
        const actualVer = existing ? Number(existing.draftVersion ?? 1) : 0;
        const versionMatches =
          Number.isInteger(expectedVer) &&
          expectedVer >= 0 &&
          (existing ? actualVer === expectedVer : expectedVer === 0);
        if (!versionMatches) {
          throw new Session14SummaryVersionConflictError(
            `[session14ClassSummaryRepo.saveAutoGenerated] Xung đột phiên bản tổng kết Buổi 14 lớp ${normalized} (expected v${params.expectedVersion}, actual v${actualVer}).`,
            {
              latestRecord: existing ?? null,
              expectedVersion: expectedVer,
              actualVersion: actualVer,
            }
          );
        }
      }

      if (
        existing &&
        existing.isEditedByTeacher === 1 &&
        !params.forceOverwriteEdited &&
        String(existing.summaryHtml || "").trim().length > 0
      ) {
        return existing;
      }

      const cleanTitle = String(params.title || "").trim();
      const cleanBody = String(params.bodyText || "").trim();
      const cleanHtml = String(params.summaryHtml || "").trim();
      const hash = calculateSha256(cleanHtml);
      const keepVerified =
        existing &&
        existing.status === "VERIFIED" &&
        existing.contentHash === hash &&
        Boolean(existing.verifiedAt);

      db.prepare(
        `INSERT INTO spck_session14_class_summaries (
          classId, title, bodyText, summaryHtml, isEditedByTeacher, draftVersion, status, contentHash, verifiedAt, errorMessage, updatedAt
        ) VALUES (?, ?, ?, ?, 0, 1, ?, ?, ?, NULL, datetime('now', 'localtime'))
        ON CONFLICT(classId) DO UPDATE SET
          title = excluded.title,
          bodyText = excluded.bodyText,
          summaryHtml = excluded.summaryHtml,
          isEditedByTeacher = 0,
          draftVersion = CASE
            WHEN excluded.contentHash = spck_session14_class_summaries.contentHash
             AND excluded.status = spck_session14_class_summaries.status
             AND spck_session14_class_summaries.isEditedByTeacher = 0
            THEN spck_session14_class_summaries.draftVersion
            ELSE spck_session14_class_summaries.draftVersion + 1
          END,
          status = excluded.status,
          contentHash = excluded.contentHash,
          verifiedAt = excluded.verifiedAt,
          errorMessage = NULL,
          updatedAt = datetime('now', 'localtime')`
      ).run(
        normalized,
        cleanTitle,
        cleanBody,
        cleanHtml,
        keepVerified ? "VERIFIED" : "DRAFT",
        hash,
        keepVerified ? existing?.verifiedAt ?? null : null
      );
      return this.findOne(normalized)!;
    });
  },

  saveTeacherDraft(params: {
    classId: string;
    title: string;
    bodyText: string;
    summaryHtml: string;
    approve?: boolean;
    expectedVersion?: number;
  }): Session14ClassSummaryRecord {
    const normalized = String(params.classId || "").trim().toUpperCase();
    const cleanTitle = String(params.title || "").trim();
    const cleanBody = String(params.bodyText || "").trim();
    const cleanHtml = String(params.summaryHtml || "").trim();
    const hash = calculateSha256(cleanHtml);
    const nextStatus = params.approve ? "APPROVED" : "DRAFT";
    const db = getDb();
    return runImmediateTransaction(db, () => {
      if (params.expectedVersion !== undefined) {
        const existing = this.findOne(normalized);
        const expectedVer = Number(params.expectedVersion);
        const actualVer = existing ? Number(existing.draftVersion ?? 1) : 0;
        const versionMatches =
          Number.isInteger(expectedVer) &&
          expectedVer >= 0 &&
          (existing ? actualVer === expectedVer : expectedVer === 0);
        if (!versionMatches) {
          throw new Session14SummaryVersionConflictError(
            `[session14ClassSummaryRepo.saveTeacherDraft] Xung đột phiên bản tổng kết Buổi 14 lớp ${normalized} (expected v${params.expectedVersion}, actual v${actualVer}).`,
            {
              latestRecord: existing ?? null,
              expectedVersion: expectedVer,
              actualVersion: actualVer,
            }
          );
        }
      }

      db.prepare(
        `INSERT INTO spck_session14_class_summaries (
          classId, title, bodyText, summaryHtml, isEditedByTeacher, draftVersion, status, contentHash, verifiedAt, errorMessage, updatedAt
        ) VALUES (?, ?, ?, ?, 1, 1, ?, ?, NULL, NULL, datetime('now', 'localtime'))
        ON CONFLICT(classId) DO UPDATE SET
          title = excluded.title,
          bodyText = excluded.bodyText,
          summaryHtml = excluded.summaryHtml,
          isEditedByTeacher = 1,
          draftVersion = spck_session14_class_summaries.draftVersion + 1,
          status = excluded.status,
          contentHash = excluded.contentHash,
          verifiedAt = CASE WHEN excluded.contentHash = spck_session14_class_summaries.contentHash AND spck_session14_class_summaries.status = 'VERIFIED' THEN spck_session14_class_summaries.verifiedAt ELSE NULL END,
          errorMessage = NULL,
          updatedAt = datetime('now', 'localtime')`
      ).run(normalized, cleanTitle, cleanBody, cleanHtml, nextStatus, hash);
      return this.findOne(normalized)!;
    });
  },

  markVerified(
    classId: string,
    summaryHtml: string,
    expectedCas?: { expectedContentHash?: string; expectedDraftVersion?: number }
  ): Session14ClassSummaryRecord {
    const normalized = String(classId || "").trim().toUpperCase();
    const db = getDb();
    return runImmediateTransaction(db, () => {
      const existing = this.findOne(normalized);
      const cleanHtml = String(summaryHtml || existing?.summaryHtml || "").trim();
      const hash = calculateSha256(cleanHtml);

      if (existing) {
        const liveHtml = String(existing.summaryHtml || "").trim();
        const liveHash = liveHtml ? calculateSha256(liveHtml) : "";
        const storedHash = String(existing.contentHash || "").trim();
        const liveVersion = Number(existing.draftVersion ?? 1);

        if (liveHtml && (liveHash !== hash || (storedHash && storedHash !== hash))) {
          throw new Error(
            `[session14ClassSummaryRepo.markVerified] Tổng kết Buổi 14 của lớp ${normalized} đã bị chỉnh sửa đồng thời (hash mismatch). Đã chặn ghi đè bản mới bằng trạng thái VERIFIED cũ.`
          );
        }
        if (
          expectedCas?.expectedContentHash &&
          (liveHash !== expectedCas.expectedContentHash ||
            (storedHash && storedHash !== expectedCas.expectedContentHash))
        ) {
          throw new Error(
            `[session14ClassSummaryRepo.markVerified] Sai lệch mã băm CAS tổng kết Buổi 14 của lớp ${normalized}. Đã chặn đánh dấu VERIFIED.`
          );
        }
        if (
          expectedCas?.expectedDraftVersion !== undefined &&
          liveVersion !== Number(expectedCas.expectedDraftVersion)
        ) {
          throw new Error(
            `[session14ClassSummaryRepo.markVerified] Sai lệch phiên bản CAS tổng kết Buổi 14 của lớp ${normalized} (expected v${expectedCas.expectedDraftVersion}, live v${liveVersion}). Đã chặn đánh dấu VERIFIED.`
          );
        }

        const updRes = db
          .prepare(
            `UPDATE spck_session14_class_summaries
             SET status = 'VERIFIED',
                 draftVersion = draftVersion + 1,
                 contentHash = ?,
                 verifiedAt = datetime('now', 'localtime'),
                 errorMessage = NULL,
                 updatedAt = datetime('now', 'localtime')
             WHERE classId = ? AND draftVersion = ?`
          )
          .run(hash, normalized, liveVersion);
        if (updRes.changes !== 1) {
          throw new Error(
            `[session14ClassSummaryRepo.markVerified] Xung đột phiên bản đồng thời khi đánh dấu VERIFIED tổng kết Buổi 14 lớp ${normalized}.`
          );
        }
        return this.findOne(normalized)!;
      }

      if (expectedCas?.expectedDraftVersion !== undefined) {
        throw new Error(
          `[session14ClassSummaryRepo.markVerified] Bản nháp tổng kết Buổi 14 lớp ${normalized} (v${expectedCas.expectedDraftVersion}) không còn tồn tại.`
        );
      }

      db.prepare(
        `INSERT INTO spck_session14_class_summaries (
          classId, title, bodyText, summaryHtml, isEditedByTeacher, draftVersion, status, contentHash, verifiedAt, errorMessage, updatedAt
        ) VALUES (?, '', '', ?, 0, 1, 'VERIFIED', ?, datetime('now', 'localtime'), NULL, datetime('now', 'localtime'))`
      ).run(normalized, cleanHtml, hash);
      return this.findOne(normalized)!;
    });
  },

  markFailed(
    classId: string,
    errorMessage: string,
    expectedCas?: { expectedContentHash?: string; expectedDraftVersion?: number }
  ): Session14ClassSummaryRecord | undefined {
    const normalized = String(classId || "").trim().toUpperCase();
    const db = getDb();
    return runImmediateTransaction(db, () => {
      const existing = this.findOne(normalized);
      if (!existing) return undefined;
      const liveHtml = String(existing.summaryHtml || "").trim();
      const liveHash = liveHtml ? calculateSha256(liveHtml) : "";
      const storedHash = String(existing.contentHash || "").trim();
      const liveVersion = Number(existing.draftVersion ?? 1);

      if (expectedCas) {
        if (
          expectedCas.expectedContentHash &&
          (liveHash !== expectedCas.expectedContentHash ||
            (storedHash && storedHash !== expectedCas.expectedContentHash))
        ) {
          return existing;
        }
        if (
          expectedCas.expectedDraftVersion !== undefined &&
          liveVersion !== Number(expectedCas.expectedDraftVersion)
        ) {
          return existing;
        }
      }

      db.prepare(
        `UPDATE spck_session14_class_summaries
         SET status = 'FAILED', errorMessage = ?, updatedAt = datetime('now', 'localtime')
         WHERE classId = ? AND draftVersion = ?`
      ).run(errorMessage, normalized, liveVersion);
      return this.findOne(normalized);
    });
  },
};

export const lmsResourceCacheRepo = {
  get(
    sha256: string,
    fileSize?: number,
    ext?: string,
    allowedPrefix?: string
  ): string | null {
    const cleanHash = String(sha256 || "").trim().toLowerCase();
    if (!cleanHash) return null;
    const db = getDb();
    const row = db
      .prepare(
        `SELECT sha256, fileSize, ext, remoteUrl FROM lms_resource_upload_cache WHERE sha256 = ?`
      )
      .get(cleanHash) as
      | { sha256: string; fileSize: number; ext: string; remoteUrl: string }
      | undefined;
    if (!row || !row.remoteUrl) return null;
    if (
      typeof fileSize === "number" &&
      Number.isFinite(fileSize) &&
      Number(row.fileSize) !== fileSize
    ) {
      return null;
    }
    if (
      ext !== undefined &&
      String(ext || "").trim().toLowerCase() !== String(row.ext || "").trim().toLowerCase()
    ) {
      return null;
    }
    const url = String(row.remoteUrl).trim();
    if (allowedPrefix) {
      if (!url.startsWith(allowedPrefix)) return null;
    } else if (
      !url.startsWith("https://resources.mindx.edu.vn/") &&
      !url.startsWith("http://127.0.0.1:")
    ) {
      return null;
    }
    return url;
  },

  set(sha256: string, fileSize: number, ext: string, remoteUrl: string): void {
    const cleanHash = String(sha256 || "").trim().toLowerCase();
    const cleanUrl = String(remoteUrl || "").trim();
    if (!cleanHash || !cleanUrl) return;
    const cleanExt = String(ext || "").trim().toLowerCase();
    const db = getDb();
    db.prepare(
      `INSERT INTO lms_resource_upload_cache (sha256, fileSize, ext, remoteUrl, updatedAt)
       VALUES (?, ?, ?, ?, datetime('now', 'localtime'))
       ON CONFLICT(sha256) DO UPDATE SET
         fileSize = excluded.fileSize,
         ext = excluded.ext,
         remoteUrl = excluded.remoteUrl,
         updatedAt = datetime('now', 'localtime')`
    ).run(cleanHash, Math.max(0, Math.round(Number(fileSize) || 0)), cleanExt, cleanUrl);
  },
};

// ==========================================
// 9. TEACHING FINAL PROJECTS (v3.2.0)
// ==========================================

export interface TeachingStudentItem {
  id: number;
  studentName: string;
  classCode: string;
  status: string;
}

export interface TeachingProjectTaskItem {
  slotIndex: number;
  taskId?: number | null;
  taskName: string;
  description: string;
  weightPercent: number;
  deadline: string;
  assignedStudentIds: number[];
}

export type TeachingProjectStatus =
  | "DRAFT"
  | "WAITING_APPROVAL"
  | "APPROVED"
  | "SAVING"
  | "VERIFIED"
  | "FAILED";

export interface TeachingFinalProjectRecord {
  id?: number;
  classId: string;
  teachingProjectId?: number | null;
  projectName: string;
  startDate: string;
  endDate: string;
  description: string;
  tasksJson: string;
  studentsJson: string;
  progressJson: string;
  draftVersion: number;
  status: TeachingProjectStatus;
  contentHash: string;
  verifiedAt?: string | null;
  verifiedSnapshotJson?: string;
  errorMessage?: string | null;
  createdAt?: string;
  updatedAt?: string;
}

/**
 * Validates that a date string is a real calendar date in YYYY-MM-DD format (and not 0000-00-00).
 */
export function isValidIsoDateYmd(rawDate?: string | null): boolean {
  const s = String(rawDate || "").trim();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s) || s === "0000-00-00") return false;
  const [yStr, mStr, dStr] = s.split("-");
  const y = Number(yStr);
  const m = Number(mStr);
  const d = Number(dStr);
  if (!Number.isInteger(y) || y < 2020 || y > 2100) return false;
  if (!Number.isInteger(m) || m < 1 || m > 12) return false;
  if (!Number.isInteger(d) || d < 1 || d > 31) return false;
  const dt = new Date(Date.UTC(y, m - 1, d));
  return (
    dt.getUTCFullYear() === y &&
    dt.getUTCMonth() === m - 1 &&
    dt.getUTCDate() === d
  );
}

/**
 * Normalizes a date or ISO timestamp string (`DD/MM/YYYY`, `DD-MM-YYYY`, `YYYY-MM-DD`,
 * or ISO datetime converted to Asia/Ho_Chi_Minh UTC+7 calendar date) into `YYYY-MM-DD`, or `""` if invalid.
 */
export function normalizeDateToIsoYmd(rawDate?: string | null): string {
  const s = String(rawDate || "").trim();
  if (!s || s === "0000-00-00") return "";
  if (isValidIsoDateYmd(s)) return s;

  const naiveDt = s.match(
    /^(\d{4}-\d{2}-\d{2})[T\s]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?$/
  );
  if (naiveDt) {
    return isValidIsoDateYmd(naiveDt[1]) ? naiveDt[1] : "";
  }

  const tzDt = s.match(
    /^(\d{4}-\d{2}-\d{2})T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(Z|[+-]\d{2}:?\d{2})$/i
  );
  if (tzDt && isValidIsoDateYmd(tzDt[1])) {
    const normalizedIso = s.replace(/([+-]\d{2})(\d{2})$/, "$1:$2");
    const ms = Date.parse(normalizedIso);
    if (Number.isFinite(ms)) {
      const vn = new Date(ms + 7 * 60 * 60 * 1000);
      const y = String(vn.getUTCFullYear()).padStart(4, "0");
      const m = String(vn.getUTCMonth() + 1).padStart(2, "0");
      const d = String(vn.getUTCDate()).padStart(2, "0");
      const candidate = `${y}-${m}-${d}`;
      return isValidIsoDateYmd(candidate) ? candidate : "";
    }
  }

  const dmy = s.match(/^(\d{1,2})[\/\-](\d{1,2})[\/\-](\d{2,4})$/);
  if (dmy) {
    const first = Number(dmy[1]);
    const second = Number(dmy[2]);
    const thirdRaw = dmy[3];
    if (dmy[1].length === 4 || first > 31) {
      const candidate = `${String(first).padStart(4, "0")}-${String(second).padStart(2, "0")}-${String(Number(thirdRaw)).padStart(2, "0")}`;
      return isValidIsoDateYmd(candidate) ? candidate : "";
    }
    const year = thirdRaw.length === 2 ? 2000 + Number(thirdRaw) : Number(thirdRaw);
    const candidate = `${String(year).padStart(4, "0")}-${String(second).padStart(2, "0")}-${String(first).padStart(2, "0")}`;
    return isValidIsoDateYmd(candidate) ? candidate : "";
  }
  return "";
}

/**
 * Builds the default project name for Teaching (`SPCK - <ShortClassCode>`).
 * Example: `VT-C4K-GA38` -> `SPCK - GA38`, `VT-JSB16` -> `SPCK - JSB16`.
 */
export function buildDefaultTeachingProjectName(
  classCode: string,
  useFullCode: boolean = false
): string {
  const clean = String(classCode || "").trim().toUpperCase();
  if (!clean) return "SPCK";
  if (useFullCode) return `SPCK - ${clean}`;
  const shortCode = clean
    .replace(/^[A-Z]{2,4}-(?:C4K-|ROB-)?/i, "")
    .trim();
  return `SPCK - ${shortCode || clean}`;
}

export function normalizeAssignedStudentIds(raw: unknown): number[] {
  let arr: unknown[] = [];
  if (Array.isArray(raw)) {
    arr = raw;
  } else if (typeof raw === "string" && raw.trim()) {
    try {
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed)) arr = parsed;
    } catch {
      arr = [];
    }
  }
  const set = new Set<number>();
  for (const item of arr) {
    const n = Number(item);
    if (Number.isInteger(n) && n > 0) {
      set.add(n);
    }
  }
  return Array.from(set).sort((a, b) => a - b);
}

export function normalizeTeachingProjectTasks(
  rawTasks: unknown,
  fallbackEndDate?: string,
  fallbackStudentIds?: number[]
): TeachingProjectTaskItem[] {
  let list: any[] = [];
  if (Array.isArray(rawTasks)) {
    list = rawTasks;
  } else if (typeof rawTasks === "string" && rawTasks.trim()) {
    try {
      const parsed = JSON.parse(rawTasks);
      if (Array.isArray(parsed)) list = parsed;
    } catch {
      list = [];
    }
  }

  const validFallbackDeadline = normalizeDateToIsoYmd(fallbackEndDate);
  const defaultStudents = normalizeAssignedStudentIds(fallbackStudentIds || []);

  return list.map((item, idx) => {
    const rawTaskId = item?.taskId ?? item?.id ?? null;
    const numTaskId =
      rawTaskId !== null && rawTaskId !== undefined && String(rawTaskId).trim() !== ""
        ? Number(rawTaskId)
        : null;
    const taskId =
      numTaskId !== null && Number.isInteger(numTaskId) && numTaskId > 0
        ? numTaskId
        : null;

    const hasExplicitWeight =
      item?.weightPercent !== undefined || item?.weight_percent !== undefined;
    const rawWeight = Number(item?.weightPercent ?? item?.weight_percent);
    const weightPercent = hasExplicitWeight
      ? Number.isFinite(rawWeight)
        ? rawWeight
        : 0
      : 20;

    const hasExplicitDeadline =
      item?.deadline !== undefined && item?.deadline !== null;
    const deadline = hasExplicitDeadline
      ? normalizeDateToIsoYmd(item.deadline)
      : validFallbackDeadline || "";

    const hasExplicitAssigned =
      item?.assignedStudentIds !== undefined || item?.assigned_students !== undefined;
    const rawAssigned =
      item?.assignedStudentIds !== undefined
        ? item.assignedStudentIds
        : item?.assigned_students;
    const assignedStudentIds = hasExplicitAssigned
      ? normalizeAssignedStudentIds(rawAssigned)
      : defaultStudents;

    return {
      slotIndex: idx + 1,
      taskId,
      taskName: String(item?.taskName ?? item?.task_name ?? "")
        .replace(/\r\n/g, "\n")
        .trim(),
      description: String(item?.description ?? "")
        .replace(/\r\n/g, "\n")
        .trim(),
      weightPercent,
      deadline,
      assignedStudentIds,
    };
  });
}

export function computeTeachingProjectHash(input: {
  classId: string;
  projectName: string;
  startDate: string;
  endDate: string;
  description?: string;
  tasks?: TeachingProjectTaskItem[] | string;
}): string {
  const normalizedClassId = String(input.classId || "").trim().toUpperCase();
  const tasks = normalizeTeachingProjectTasks(input.tasks);
  const canonical = {
    classId: normalizedClassId,
    projectName: String(input.projectName || "").trim(),
    startDate: normalizeDateToIsoYmd(input.startDate),
    endDate: normalizeDateToIsoYmd(input.endDate),
    description: String(input.description || "")
      .replace(/\r\n/g, "\n")
      .trim(),
    tasks: tasks.map((t, idx) => ({
      slotIndex: idx + 1,
      taskName: String(t.taskName || "").trim(),
      description: String(t.description || "")
        .replace(/\r\n/g, "\n")
        .trim(),
      weightPercent: Number(t.weightPercent) || 0,
      deadline: normalizeDateToIsoYmd(t.deadline),
      assignedStudentIds: normalizeAssignedStudentIds(t.assignedStudentIds),
    })),
  };
  return calculateSha256(JSON.stringify(canonical));
}

export function validateTeachingProjectForApproval(input: {
  classId: string;
  projectName: string;
  startDate: string;
  endDate: string;
  description?: string;
  tasks?: TeachingProjectTaskItem[] | string;
}): { ok: boolean; reason?: string; normalizedTasks: TeachingProjectTaskItem[] } {
  const projectName = String(input.projectName || "").trim();
  if (!projectName) {
    return {
      ok: false,
      reason: "Tên dự án không được để trống (ví dụ: SPCK - GA38).",
      normalizedTasks: [],
    };
  }

  const startDate = normalizeDateToIsoYmd(input.startDate);
  const endDate = normalizeDateToIsoYmd(input.endDate);
  if (!startDate) {
    return {
      ok: false,
      reason: "Ngày bắt đầu dự án không hợp lệ (cần định dạng YYYY-MM-DD).",
      normalizedTasks: [],
    };
  }
  if (!endDate) {
    return {
      ok: false,
      reason: "Ngày kết thúc dự án không hợp lệ (cần định dạng YYYY-MM-DD).",
      normalizedTasks: [],
    };
  }
  if (startDate > endDate) {
    return {
      ok: false,
      reason: `Ngày bắt đầu (${startDate}) không được lớn hơn Ngày kết thúc (${endDate}).`,
      normalizedTasks: [],
    };
  }

  // Strict validation without fallback deadline or fallback student roster
  const tasks = normalizeTeachingProjectTasks(input.tasks);
  if (tasks.length !== 5) {
    return {
      ok: false,
      reason: `Theo quy tắc bắt buộc phải có đúng 5 phần công việc (hiện có ${tasks.length} phần).`,
      normalizedTasks: tasks,
    };
  }

  let totalWeight = 0;
  for (let i = 0; i < tasks.length; i++) {
    const t = tasks[i];
    const num = i + 1;
    if (!t.taskName.trim()) {
      return {
        ok: false,
        reason: `Phần công việc thứ ${num} chưa có tên công việc (Phần chung).`,
        normalizedTasks: tasks,
      };
    }
    if (!t.description.trim()) {
      return {
        ok: false,
        reason: `Phần công việc thứ ${num} ("${t.taskName}") chưa có Mô tả công việc chi tiết.`,
        normalizedTasks: tasks,
      };
    }
    if (!Number.isInteger(t.weightPercent) || t.weightPercent < 1 || t.weightPercent > 100) {
      return {
        ok: false,
        reason: `Phần công việc thứ ${num} có tỷ trọng không hợp lệ (${t.weightPercent}%).`,
        normalizedTasks: tasks,
      };
    }
    if (!isValidIsoDateYmd(t.deadline)) {
      return {
        ok: false,
        reason: `Phần công việc thứ ${num} chưa có ngày Deadline hợp lệ (không được để 0000-00-00).`,
        normalizedTasks: tasks,
      };
    }
    if (!t.assignedStudentIds || t.assignedStudentIds.length === 0) {
      return {
        ok: false,
        reason: `Phần công việc thứ ${num} chưa được giao cho học sinh nào.`,
        normalizedTasks: tasks,
      };
    }
    totalWeight += t.weightPercent;
  }

  if (totalWeight !== 100) {
    return {
      ok: false,
      reason: `Tổng tỷ trọng của 5 phần công việc phải bằng đúng 100% (hiện tại là ${totalWeight}%).`,
      normalizedTasks: tasks,
    };
  }

  return { ok: true, normalizedTasks: tasks };
}

export const teachingProjectRepo = {
  findOne(classId: string): TeachingFinalProjectRecord | undefined {
    const db = getDb();
    const normalizedClassId = String(classId || "").trim().toUpperCase();
    return db
      .prepare(`SELECT * FROM teaching_final_projects WHERE classId = ?`)
      .get(normalizedClassId) as TeachingFinalProjectRecord | undefined;
  },

  parseTasks(record?: TeachingFinalProjectRecord | null): TeachingProjectTaskItem[] {
    if (!record || !record.tasksJson) return [];
    return normalizeTeachingProjectTasks(record.tasksJson);
  },

  getOrInit(
    classId: string,
    defaults?: Partial<{
      teachingProjectId: number | null;
      projectName: string;
      startDate: string;
      endDate: string;
      description: string;
      tasks: TeachingProjectTaskItem[];
      students: TeachingStudentItem[];
      progress: Record<string, number>;
    }>
  ): TeachingFinalProjectRecord {
    const normalizedClassId = String(classId || "").trim().toUpperCase();
    const existing = this.findOne(normalizedClassId);
    if (existing) return existing;

    const db = getDb();
    const projectName =
      defaults?.projectName?.trim() || buildDefaultTeachingProjectName(normalizedClassId);
    const startDate = normalizeDateToIsoYmd(defaults?.startDate);
    const endDate = normalizeDateToIsoYmd(defaults?.endDate);
    const description = String(defaults?.description || "").trim();
    const students = Array.isArray(defaults?.students) ? defaults!.students : [];
    const studentIds = students.map((s) => s.id);
    const tasks = normalizeTeachingProjectTasks(defaults?.tasks || [], endDate, studentIds);
    const progress = defaults?.progress || {};

    db.prepare(
      `INSERT INTO teaching_final_projects (
        classId, teachingProjectId, projectName, startDate, endDate, description,
        tasksJson, studentsJson, progressJson, draftVersion, status, contentHash,
        createdAt, updatedAt
      ) VALUES (
        ?, ?, ?, ?, ?, ?,
        ?, ?, ?, 1, 'DRAFT', '',
        datetime('now', 'localtime'), datetime('now', 'localtime')
      )`
    ).run(
      normalizedClassId,
      defaults?.teachingProjectId ?? null,
      projectName,
      startDate,
      endDate,
      description,
      JSON.stringify(tasks),
      JSON.stringify(students),
      JSON.stringify(progress)
    );

    return this.findOne(normalizedClassId)!;
  },

  syncRemoteMetadata(input: {
    classId: string;
    teachingProjectId?: number | null;
    students?: TeachingStudentItem[];
    progress?: Record<string, number>;
  }): TeachingFinalProjectRecord {
    const normalizedClassId = String(input.classId || "").trim().toUpperCase();
    const current = this.getOrInit(normalizedClassId);
    const nextProjectId =
      input.teachingProjectId !== undefined
        ? input.teachingProjectId
        : current.teachingProjectId ?? null;
    const nextStudentsJson =
      input.students !== undefined
        ? JSON.stringify(input.students)
        : current.studentsJson;
    const nextProgressJson =
      input.progress !== undefined
        ? JSON.stringify(input.progress)
        : current.progressJson;

    const db = getDb();
    db.prepare(
      `UPDATE teaching_final_projects
       SET teachingProjectId = ?,
           studentsJson = ?,
           progressJson = ?,
           updatedAt = datetime('now', 'localtime')
       WHERE classId = ?`
    ).run(nextProjectId, nextStudentsJson, nextProgressJson, normalizedClassId);

    return this.findOne(normalizedClassId)!;
  },

  saveDraft(input: {
    classId: string;
    teachingProjectId?: number | null;
    projectName?: string;
    startDate?: string;
    endDate?: string;
    description?: string;
    tasks?: TeachingProjectTaskItem[];
    students?: TeachingStudentItem[];
    progress?: Record<string, number>;
    expectedVersion?: number;
  }): {
    success: boolean;
    conflict?: boolean;
    currentVersion?: number;
    downgradedFromApproved?: boolean;
    error?: string;
    record: TeachingFinalProjectRecord;
  } {
    const normalizedClassId = String(input.classId || "").trim().toUpperCase();
    const current = this.getOrInit(normalizedClassId);

    if (
      input.expectedVersion !== undefined &&
      input.expectedVersion !== null &&
      Number(input.expectedVersion) !== Number(current.draftVersion)
    ) {
      return {
        success: false,
        conflict: true,
        currentVersion: current.draftVersion,
        error: `Dữ liệu dự án lớp ${normalizedClassId} đã thay đổi ở phiên bản mới hơn (v${current.draftVersion}). Vui lòng tải lại trước khi lưu.`,
        record: current,
      };
    }

    const nextTeachingProjectId =
      input.teachingProjectId !== undefined
        ? input.teachingProjectId
        : current.teachingProjectId ?? null;
    const nextProjectName =
      input.projectName !== undefined
        ? String(input.projectName).trim()
        : current.projectName;
    const nextStartDate =
      input.startDate !== undefined
        ? normalizeDateToIsoYmd(input.startDate)
        : current.startDate;
    const nextEndDate =
      input.endDate !== undefined
        ? normalizeDateToIsoYmd(input.endDate)
        : current.endDate;
    const nextDescription =
      input.description !== undefined
        ? String(input.description).replace(/\r\n/g, "\n").trim()
        : current.description;

    let nextStudents: TeachingStudentItem[] = [];
    if (input.students !== undefined) {
      nextStudents = input.students;
    } else {
      try {
        nextStudents = JSON.parse(current.studentsJson || "[]");
      } catch {
        nextStudents = [];
      }
    }

    const nextTasks =
      input.tasks !== undefined
        ? normalizeTeachingProjectTasks(input.tasks)
        : normalizeTeachingProjectTasks(current.tasksJson);

    let nextProgress: Record<string, number> = {};
    if (input.progress !== undefined) {
      nextProgress = input.progress;
    } else {
      try {
        nextProgress = JSON.parse(current.progressJson || "{}");
      } catch {
        nextProgress = {};
      }
    }

    const oldHash = computeTeachingProjectHash({
      classId: normalizedClassId,
      projectName: current.projectName,
      startDate: current.startDate,
      endDate: current.endDate,
      description: current.description,
      tasks: current.tasksJson,
    });

    const newHash = computeTeachingProjectHash({
      classId: normalizedClassId,
      projectName: nextProjectName,
      startDate: nextStartDate,
      endDate: nextEndDate,
      description: nextDescription,
      tasks: nextTasks,
    });

    const contentChanged = newHash !== oldHash;
    let nextStatus: TeachingProjectStatus = current.status;
    let nextContentHash = current.contentHash;
    let downgradedFromApproved = false;

    if (current.status === "APPROVED" || current.status === "VERIFIED") {
      if (!current.contentHash || newHash !== current.contentHash) {
        nextStatus = "WAITING_APPROVAL";
        nextContentHash = "";
        downgradedFromApproved = true;
      }
    } else if (current.status === "FAILED" || current.status === "SAVING") {
      nextStatus = "WAITING_APPROVAL";
      nextContentHash = "";
    } else if (contentChanged && current.status === "DRAFT") {
      nextStatus = "WAITING_APPROVAL";
    }

    const nextVersion = contentChanged || downgradedFromApproved
      ? current.draftVersion + 1
      : current.draftVersion;

    const db = getDb();
    db.prepare(
      `UPDATE teaching_final_projects
       SET teachingProjectId = ?,
           projectName = ?,
           startDate = ?,
           endDate = ?,
           description = ?,
           tasksJson = ?,
           studentsJson = ?,
           progressJson = ?,
           draftVersion = ?,
           status = ?,
           contentHash = ?,
           errorMessage = CASE WHEN ? = 1 THEN 'Nội dung đã chỉnh sửa sau khi duyệt, cần bấm Duyệt lại.' ELSE errorMessage END,
           updatedAt = datetime('now', 'localtime')
       WHERE classId = ?`
    ).run(
      nextTeachingProjectId,
      nextProjectName,
      nextStartDate,
      nextEndDate,
      nextDescription,
      JSON.stringify(nextTasks),
      JSON.stringify(nextStudents),
      JSON.stringify(nextProgress),
      nextVersion,
      nextStatus,
      nextContentHash,
      downgradedFromApproved ? 1 : 0,
      normalizedClassId
    );

    return {
      success: true,
      downgradedFromApproved,
      record: this.findOne(normalizedClassId)!,
    };
  },

  approveDraft(
    classId: string,
    expectedVersion?: number
  ): {
    success: boolean;
    conflict?: boolean;
    currentVersion?: number;
    error?: string;
    record: TeachingFinalProjectRecord;
  } {
    const normalizedClassId = String(classId || "").trim().toUpperCase();
    const current = this.getOrInit(normalizedClassId);

    if (
      expectedVersion !== undefined &&
      expectedVersion !== null &&
      Number(expectedVersion) !== Number(current.draftVersion)
    ) {
      return {
        success: false,
        conflict: true,
        currentVersion: current.draftVersion,
        error: `Bản nháp dự án lớp ${normalizedClassId} đã thay đổi (v${current.draftVersion}). Vui lòng kiểm tra lại trước khi Duyệt.`,
        record: current,
      };
    }

    const validation = validateTeachingProjectForApproval({
      classId: normalizedClassId,
      projectName: current.projectName,
      startDate: current.startDate,
      endDate: current.endDate,
      description: current.description,
      tasks: current.tasksJson,
    });

    if (!validation.ok) {
      return {
        success: false,
        error: validation.reason,
        record: current,
      };
    }

    const hash = computeTeachingProjectHash({
      classId: normalizedClassId,
      projectName: current.projectName,
      startDate: current.startDate,
      endDate: current.endDate,
      description: current.description,
      tasks: validation.normalizedTasks,
    });

    const db = getDb();
    db.prepare(
      `UPDATE teaching_final_projects
       SET tasksJson = ?,
           status = 'APPROVED',
           contentHash = ?,
           errorMessage = NULL,
           updatedAt = datetime('now', 'localtime')
       WHERE classId = ?`
    ).run(JSON.stringify(validation.normalizedTasks), hash, normalizedClassId);

    return {
      success: true,
      record: this.findOne(normalizedClassId)!,
    };
  },

  markSaving(classId: string, expectedHash: string): TeachingFinalProjectRecord {
    const normalizedClassId = String(classId || "").trim().toUpperCase();
    const current = this.getOrInit(normalizedClassId);
    const liveHash = computeTeachingProjectHash({
      classId: normalizedClassId,
      projectName: current.projectName,
      startDate: current.startDate,
      endDate: current.endDate,
      description: current.description,
      tasks: current.tasksJson,
    });

    if (!expectedHash || liveHash !== expectedHash || current.contentHash !== expectedHash) {
      this.demoteToWaitingApproval(
        normalizedClassId,
        "Nội dung dự án đã thay đổi so với bản đã duyệt. Vui lòng bấm Duyệt lại."
      );
      throw new Error(
        `[teachingProjectRepo.markSaving] Sai lệch contentHash của lớp ${normalizedClassId}. Đã chặn đẩy lên Teaching.`
      );
    }

    const db = getDb();
    db.prepare(
      `UPDATE teaching_final_projects
       SET status = 'SAVING',
           errorMessage = NULL,
           updatedAt = datetime('now', 'localtime')
       WHERE classId = ?`
    ).run(normalizedClassId);

    return this.findOne(normalizedClassId)!;
  },

  markVerified(
    classId: string,
    expectedHash: string,
    verifiedMeta: {
      teachingProjectId: number;
      verifiedProject?: {
        projectName: string;
        startDate: string;
        endDate: string;
        description?: string;
      };
      verifiedTasks: TeachingProjectTaskItem[];
      verifiedSnapshot?: unknown;
    }
  ): TeachingFinalProjectRecord {
    const normalizedClassId = String(classId || "").trim().toUpperCase();
    const current = this.getOrInit(normalizedClassId);
    const currentHash = computeTeachingProjectHash({
      classId: normalizedClassId,
      projectName: current.projectName,
      startDate: current.startDate,
      endDate: current.endDate,
      description: current.description,
      tasks: current.tasksJson,
    });

    const verifiedProj = verifiedMeta.verifiedProject;
    const verifiedHash = computeTeachingProjectHash({
      classId: normalizedClassId,
      projectName: verifiedProj ? verifiedProj.projectName : current.projectName,
      startDate: verifiedProj ? verifiedProj.startDate : current.startDate,
      endDate: verifiedProj ? verifiedProj.endDate : current.endDate,
      description:
        verifiedProj && verifiedProj.description !== undefined
          ? verifiedProj.description
          : current.description,
      tasks: verifiedMeta.verifiedTasks,
    });

    if (!expectedHash || currentHash !== expectedHash || verifiedHash !== expectedHash) {
      this.demoteToWaitingApproval(
        normalizedClassId,
        "Nội dung dự án bị thay đổi hoặc không khớp với dữ liệu đối chiếu từ Teaching."
      );
      throw new Error(
        `[teachingProjectRepo.markVerified] Sai lệch mã băm nội dung dự án lớp ${normalizedClassId}. Đã chặn đánh dấu VERIFIED.`
      );
    }

    const db = getDb();
    db.prepare(
      `UPDATE teaching_final_projects
       SET teachingProjectId = ?,
           tasksJson = ?,
           status = 'VERIFIED',
           contentHash = ?,
           verifiedAt = datetime('now', 'localtime'),
           verifiedSnapshotJson = ?,
           errorMessage = NULL,
           updatedAt = datetime('now', 'localtime')
       WHERE classId = ?`
    ).run(
      verifiedMeta.teachingProjectId,
      JSON.stringify(verifiedMeta.verifiedTasks),
      expectedHash,
      JSON.stringify(verifiedMeta.verifiedSnapshot ?? {}),
      normalizedClassId
    );

    return this.findOne(normalizedClassId)!;
  },

  markFailed(classId: string, errorMessage: string): TeachingFinalProjectRecord {
    const normalizedClassId = String(classId || "").trim().toUpperCase();
    this.getOrInit(normalizedClassId);
    const db = getDb();
    db.prepare(
      `UPDATE teaching_final_projects
       SET status = 'FAILED',
           errorMessage = ?,
           updatedAt = datetime('now', 'localtime')
       WHERE classId = ?`
    ).run(errorMessage, normalizedClassId);
    return this.findOne(normalizedClassId)!;
  },

  demoteToWaitingApproval(classId: string, reason: string): TeachingFinalProjectRecord {
    const normalizedClassId = String(classId || "").trim().toUpperCase();
    this.getOrInit(normalizedClassId);
    const db = getDb();
    db.prepare(
      `UPDATE teaching_final_projects
       SET status = 'WAITING_APPROVAL',
           contentHash = '',
           errorMessage = ?,
           updatedAt = datetime('now', 'localtime')
       WHERE classId = ?`
    ).run(reason, normalizedClassId);
    return this.findOne(normalizedClassId)!;
  },

  updateProgressSnapshot(
    classId: string,
    progressMap: Record<string, number>
  ): TeachingFinalProjectRecord {
    const normalizedClassId = String(classId || "").trim().toUpperCase();
    this.getOrInit(normalizedClassId);
    const db = getDb();
    db.prepare(
      `UPDATE teaching_final_projects
       SET progressJson = ?,
           updatedAt = datetime('now', 'localtime')
       WHERE classId = ?`
    ).run(JSON.stringify(progressMap || {}), normalizedClassId);
    return this.findOne(normalizedClassId)!;
  },
};

// ============================================================================
// 10. CLASS REPORT CARDS REPOSITORY (v3.3.0 Teaching Report Card & Overrides)
// ============================================================================

import {
  computeClassReportCard,
  isValidOverrideFieldKey,
  makeOverrideKey,
  normalizeScoreToScale5,
  round2,
  type ClassReportCardLmsSnapshot,
  type ManualScoreOverrideEntry,
  type ManualScoreOverrideMap,
} from "../report-card/report-card-calculator";

export type ReportCardApprovalStatus =
  | "DRAFT"
  | "WAITING_APPROVAL"
  | "APPROVED"
  | "SAVING"
  | "VERIFIED"
  | "FAILED";

export type TeachingReportCardSyncStatus =
  | "NOT_SYNCED"
  | "SYNCING"
  | "VERIFIED"
  | "OUT_OF_SYNC"
  | "FAILED";

export interface ClassReportCardRecord {
  id: number;
  classId: string;
  classCode: string;
  lmsSnapshotJson: string;
  manualOverridesJson: string;
  selectedBtvnSessionsJson: string;
  draftVersion: number;
  status: ReportCardApprovalStatus;
  contentHash: string;
  teachingSyncStatus: TeachingReportCardSyncStatus;
  teachingSyncedAt: string | null;
  teachingVerifiedSnapshotJson: string;
  errorMessage: string | null;
  createdAt: string;
  updatedAt: string;
}

function normalizeManualCheckpointScore5(val: unknown): number | null {
  if (val === null || val === undefined || typeof val === "boolean" || val === "") return null;
  const num = typeof val === "string" ? Number(val.trim().replace(",", ".")) : Number(val);
  if (!Number.isFinite(num) || num < 0 || num > 5) return null;
  return round2(Math.max(0, Math.min(5, num)));
}

function buildNormalizedStudentSlugKey(classId: string, fullName?: string | null): string {
  const norm =
    typeof sharedStripDiacritics === "function"
      ? String(sharedStripDiacritics(String(fullName || "")) || "")
      : String(fullName || "")
          .normalize("NFD")
          .replace(/[\u0300-\u036f]/g, "")
          .replace(/đ/gi, "d")
          .toLowerCase();
  const clean = norm
    .replace(/\s+/g, " ")
    .trim()
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "");
  return clean ? `STU_${classId}_${clean.toUpperCase()}` : "";
}

function hasCompleteCheckpointCompetencyObj(obj: unknown, isLego: boolean): boolean {
  if (!obj || typeof obj !== "object" || Array.isArray(obj)) return false;
  const keys = isLego ? LEGO_COMPETENCY_KEYS : SESSION14_COMPETENCY_KEYS;
  const rec = obj as Record<string, unknown>;
  return keys.every((k) => {
    const val = Number(rec[k]);
    return Number.isInteger(val) && val >= 1 && val <= 5;
  });
}

function extractValidCheckpointCompetencyAverage(
  parsed: Record<string, unknown>,
  classId: string,
  isLego: boolean
): number | null {
  const rawAvg = parsed.competencyAverage;
  if (rawAvg !== null && rawAvg !== undefined && typeof rawAvg !== "boolean" && rawAvg !== "") {
    const num = typeof rawAvg === "string" ? Number(rawAvg.trim().replace(",", ".")) : Number(rawAvg);
    if (Number.isFinite(num) && num > 0 && num <= 5) {
      return round2(num);
    }
  }
  if (hasCompleteCheckpointCompetencyObj(parsed.lmsCompetencyScores, isLego)) {
    return calculateCompetencyAverageScore(
      parseSession14CompetencyScores(parsed.lmsCompetencyScores as Partial<SpckSession14CompetencyScores>),
      classId
    );
  }
  if (hasCompleteCheckpointCompetencyObj(parsed.competencyScores, isLego)) {
    return calculateCompetencyAverageScore(
      parseSession14CompetencyScores(parsed.competencyScores as Partial<SpckSession14CompetencyScores>),
      classId
    );
  }
  return null;
}

function collectManualCheckpointEditsByStage(
  classId: string,
  isRobotics: boolean
): Map<
  string,
  {
    userEditedTheory: boolean;
    userEditedPractice: boolean;
    theoryScore: number | null;
    practiceScore: number | null;
    competencyAverage: number | null;
    hasVerifiedCompetency: boolean;
    hasUserEditedCompetency: boolean;
  }
> {
  const out = new Map<
    string,
    {
      userEditedTheory: boolean;
      userEditedPractice: boolean;
      theoryScore: number | null;
      practiceScore: number | null;
      competencyAverage: number | null;
      hasVerifiedCompetency: boolean;
      hasUserEditedCompetency: boolean;
    }
  >();
  if (!dbInstance || !classId) return out;
  try {
    const isLego = isLegoRoboticsClassCode(classId);
    const cp1Sess = isLego ? 5 : isRobotics ? 4 : 5;
    const cp2Sess = isLego ? 9 : isRobotics ? 8 : 9;
    const fbRows = dbInstance
      .prepare(
        `SELECT sessionId, studentId, status, checkpointDataJson
         FROM session_feedbacks
         WHERE classId = ? AND checkpointDataJson IS NOT NULL AND checkpointDataJson != '' AND checkpointDataJson != '{}'`
      )
      .all(classId) as Array<{
      sessionId: string;
      studentId: string;
      status: string;
      checkpointDataJson: string;
    }>;

    const sessNumMap = new Map<string, number>();
    try {
      const sessRows = dbInstance
        .prepare(`SELECT sessionId, sessionNumber FROM classes_sessions WHERE classId = ?`)
        .all(classId) as Array<{ sessionId: string; sessionNumber: number }>;
      for (const s of sessRows) {
        if (s?.sessionId && typeof s.sessionNumber === "number") {
          sessNumMap.set(s.sessionId, s.sessionNumber);
        }
      }
    } catch {}

    for (const row of fbRows) {
      let sNum = sessNumMap.get(row.sessionId) || 0;
      if (!sNum) {
        const m = String(row.sessionId || "").match(/(?:^|[_-])SESS(?:ION)?[_-]?0*(\d+)$/i);
        if (m) sNum = Number(m[1]);
      }
      const cpStage = sNum === cp1Sess ? 1 : sNum === cp2Sess ? 2 : 0;
      if (!cpStage) continue;
      let parsed: any = null;
      try {
        parsed = JSON.parse(row.checkpointDataJson);
      } catch {
        parsed = null;
      }
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) continue;

      const hasCompleteLmsComp = hasCompleteCheckpointCompetencyObj(
        parsed.lmsCompetencyScores,
        isLego
      );
      const hasVerifiedCompetency = row.status === "VERIFIED" || hasCompleteLmsComp;
      const hasUserEditedCompetency = Boolean(parsed.userEditedCompetency);
      const competencyAverage =
        row.status === "VERIFIED"
          ? extractValidCheckpointCompetencyAverage(parsed, classId, isLego)
          : hasCompleteLmsComp
            ? calculateCompetencyAverageScore(
                parseSession14CompetencyScores(
                  parsed.lmsCompetencyScores as Partial<SpckSession14CompetencyScores>
                ),
                classId
              )
            : hasUserEditedCompetency
              ? extractValidCheckpointCompetencyAverage(parsed, classId, isLego)
              : null;

      if (!parsed.userEditedTheory && !parsed.userEditedPractice && competencyAverage === null) {
        continue;
      }
      const sid = String(row.studentId || "").trim();
      if (!sid) continue;
      out.set(`${cpStage}:${sid}`, {
        userEditedTheory: Boolean(parsed.userEditedTheory),
        userEditedPractice: Boolean(parsed.userEditedPractice),
        theoryScore: normalizeManualCheckpointScore5(parsed.theoryScore),
        practiceScore: normalizeManualCheckpointScore5(parsed.practiceScore),
        competencyAverage,
        hasVerifiedCompetency,
        hasUserEditedCompetency,
      });
    }
  } catch {}
  return out;
}

function overlayManualCheckpointFeedbacksOntoSnapshot(
  snapshot: ClassReportCardLmsSnapshot
): ClassReportCardLmsSnapshot {
  const normClassId = String(snapshot.classId || "").trim().toUpperCase();
  if (!dbInstance || !normClassId || !Array.isArray(snapshot.students) || snapshot.students.length === 0) {
    return snapshot;
  }
  const editsByStage = collectManualCheckpointEditsByStage(
    normClassId,
    Boolean(snapshot.isRobotics ?? isRoboticsClassCode(normClassId))
  );
  if (editsByStage.size === 0) return snapshot;

  let anyChanged = false;
  const nextStudents = snapshot.students.map((st: any) => {
    if (!st || typeof st !== "object") return st;
    const candidateIds = [
      String(st.studentId || "").trim(),
      String(st.crmStudentId || "").trim(),
      String(st.studentUid || "").trim(),
      String(st.lmsStudentUid || "").trim(),
      buildNormalizedStudentSlugKey(normClassId, st.fullName),
    ].filter(Boolean);

    let cp1Edit: ReturnType<typeof editsByStage.get> = undefined;
    let cp2Edit: ReturnType<typeof editsByStage.get> = undefined;
    for (const cid of candidateIds) {
      if (!cp1Edit) cp1Edit = editsByStage.get(`1:${cid}`);
      if (!cp2Edit) cp2Edit = editsByStage.get(`2:${cid}`);
      if (cp1Edit && cp2Edit) break;
    }
    if (!cp1Edit && !cp2Edit) return st;

    const prevStage = st.stageScores && typeof st.stageScores === "object" ? st.stageScores : {};
    const nextStage = { ...prevStage };
    let stuChanged = false;

    if (cp1Edit?.userEditedTheory && nextStage.cp1Theory !== cp1Edit.theoryScore) {
      nextStage.cp1Theory = cp1Edit.theoryScore;
      stuChanged = true;
    }
    if (cp1Edit?.userEditedPractice && nextStage.cp1Practice !== cp1Edit.practiceScore) {
      nextStage.cp1Practice = cp1Edit.practiceScore;
      stuChanged = true;
    }
    if (cp1Edit?.competencyAverage !== null && cp1Edit?.competencyAverage !== undefined) {
      const canOverlayCp1Comp =
        cp1Edit.hasVerifiedCompetency ||
        (cp1Edit.hasUserEditedCompetency && (nextStage.cp1Competency ?? null) === null);
      if (canOverlayCp1Comp && (nextStage.cp1Competency ?? null) !== cp1Edit.competencyAverage) {
        nextStage.cp1Competency = cp1Edit.competencyAverage;
        stuChanged = true;
      }
    }
    if (cp2Edit?.userEditedTheory && nextStage.cp2Theory !== cp2Edit.theoryScore) {
      nextStage.cp2Theory = cp2Edit.theoryScore;
      stuChanged = true;
    }
    if (cp2Edit?.userEditedPractice && nextStage.cp2Practice !== cp2Edit.practiceScore) {
      nextStage.cp2Practice = cp2Edit.practiceScore;
      stuChanged = true;
    }
    if (cp2Edit?.competencyAverage !== null && cp2Edit?.competencyAverage !== undefined) {
      const canOverlayCp2Comp =
        cp2Edit.hasVerifiedCompetency ||
        (cp2Edit.hasUserEditedCompetency && (nextStage.cp2Competency ?? null) === null);
      if (canOverlayCp2Comp && (nextStage.cp2Competency ?? null) !== cp2Edit.competencyAverage) {
        nextStage.cp2Competency = cp2Edit.competencyAverage;
        stuChanged = true;
      }
    }
    if (!stuChanged) return st;
    anyChanged = true;
    return {
      ...st,
      stageScores: nextStage,
    };
  });

  return anyChanged ? { ...snapshot, students: nextStudents } : snapshot;
}

export function parseReportCardLmsSnapshot(
  rawJson: string | null | undefined,
  fallbackClassId = ""
): ClassReportCardLmsSnapshot | null {
  if (!rawJson || !rawJson.trim() || rawJson.trim() === "{}") return null;
  try {
    const parsed = JSON.parse(rawJson);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    if (!Array.isArray(parsed.students)) return null;
    const normClassId = String(parsed.classId || fallbackClassId || "")
      .trim()
      .toUpperCase();
    const baseSnapshot: ClassReportCardLmsSnapshot = {
      classId: normClassId,
      classCode: String(parsed.classCode || normClassId).trim().toUpperCase(),
      lmsClassId: parsed.lmsClassId ? String(parsed.lmsClassId) : undefined,
      isRobotics: Boolean(parsed.isRobotics ?? isRoboticsClassCode(normClassId)),
      btvnSessions: Array.isArray(parsed.btvnSessions) ? parsed.btvnSessions : [],
      students: parsed.students,
      scrapedAt: String(parsed.scrapedAt || ""),
    };
    return overlayManualCheckpointFeedbacksOntoSnapshot(baseSnapshot);
  } catch {
    return null;
  }
}

export function parseManualOverridesMap(
  rawJson: string | null | undefined
): ManualScoreOverrideMap {
  if (!rawJson || !rawJson.trim()) return {};
  try {
    const parsed = JSON.parse(rawJson);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    const out: ManualScoreOverrideMap = {};
    for (const [k, v] of Object.entries(parsed)) {
      if (!v || typeof v !== "object" || Array.isArray(v)) continue;
      const entry = v as Record<string, unknown>;
      const studentId = String(entry.studentId || "").trim();
      const fieldKey = String(entry.fieldKey || "").trim();
      if (!studentId || !isValidOverrideFieldKey(fieldKey)) continue;
      const isStageField = !/^btvn_(\d+)_(theory|practice)$/.test(fieldKey);
      const normScore =
        entry.normScore === null
          ? null
          : typeof entry.normScore === "number" &&
            Number.isFinite(entry.normScore) &&
            entry.normScore >= 0 &&
            entry.normScore <= 5
          ? round2(entry.normScore)
          : undefined;
      if (normScore === undefined) continue;

      const maxScore = isStageField
        ? 5
        : typeof entry.maxScore === "number" &&
          Number.isFinite(entry.maxScore) &&
          entry.maxScore > 0
        ? entry.maxScore
        : undefined;

      let rawScore: number | null | undefined = undefined;
      if (normScore === null) {
        rawScore = null;
      } else if (
        typeof entry.rawScore === "number" &&
        Number.isFinite(entry.rawScore) &&
        entry.rawScore >= 0
      ) {
        const effMax = maxScore ?? (isStageField ? 5 : 100);
        if (entry.rawScore <= effMax) {
          const checkNorm =
            effMax === 5
              ? round2(entry.rawScore)
              : normalizeScoreToScale5(entry.rawScore, effMax);
          if (checkNorm === normScore) {
            rawScore = round2(entry.rawScore);
          }
        }
      }

      out[k] = {
        studentId,
        fieldKey,
        normScore,
        rawScore,
        maxScore,
        note: typeof entry.note === "string" ? entry.note : undefined,
        updatedAt: String(entry.updatedAt || ""),
      };
    }
    return out;
  } catch {
    return {};
  }
}

/**
 * Computes canonical SHA-256 contentHash over all effective report card metadata and scores
 * (merging LMS snapshot + teacher manual overrides) for Data Integrity & Drift Detection.
 */
export function computeReportCardContentHash(
  snapshot: ClassReportCardLmsSnapshot | null,
  overrides: ManualScoreOverrideMap
): string {
  if (!snapshot || !Array.isArray(snapshot.students) || snapshot.students.length === 0) {
    return "";
  }
  const computed = computeClassReportCard(snapshot, overrides, {
    includeInactiveStudents: false,
  });
  const canonicalPayload = {
    classId: computed.classId.trim().toUpperCase(),
    classCode: computed.classCode.trim().toUpperCase(),
    isRobotics: computed.isRobotics,
    btvnSessions: computed.isRobotics
      ? []
      : computed.btvnSessions.map((s) => ({
          sessionNumber: s.sessionNumber,
          title: String(s.title || "").trim(),
          hasTheory: Boolean(s.hasTheory),
          hasPractice: Boolean(s.hasPractice),
          practiceTaskCount: s.practiceTaskCount ?? (s.hasPractice ? 1 : 0),
          maxTheoryScore: s.maxTheoryScore ?? 100,
          maxPracticeScore: s.maxPracticeScore ?? 100,
        })),
    students: computed.students.map((stu) => ({
      studentId: stu.studentId,
      studentUid: stu.studentUid ?? "",
      fullName: stu.fullName.trim(),
      btvn: computed.isRobotics
        ? {}
        : Object.fromEntries(
            computed.btvnSessions.map((s) => {
              const cell = stu.btvnCells[s.sessionNumber];
              return [
                String(s.sessionNumber),
                {
                  theoryRaw: cell?.theoryRaw ?? null,
                  theoryMax: cell?.theoryMax ?? 100,
                  theoryNorm: cell?.theoryNorm ?? null,
                  isTheoryOverridden: cell?.isTheoryOverridden ?? false,
                  theoryNote: cell?.theoryNote ?? "",
                  practiceRaw: cell?.practiceRaw ?? null,
                  practiceMax: cell?.practiceMax ?? 100,
                  practiceNorm: cell?.practiceNorm ?? null,
                  isPracticeOverridden: cell?.isPracticeOverridden ?? false,
                  practiceTask1Raw: cell?.practiceTask1Raw ?? null,
                  practiceTask2Raw: cell?.practiceTask2Raw ?? null,
                  practiceNote: cell?.practiceNote ?? "",
                },
              ];
            })
          ),
      submittedCount: stu.submittedCount,
      totalAssignedItems: stu.totalAssignedItems,
      btvnAvgNorm: stu.btvnAvgNorm,
      btvnAvgRaw: stu.btvnAvgRaw,
      cp1: {
        lt: stu.cp1.theory.value,
        ltNote: stu.cp1.theory.note ?? "",
        th: stu.cp1.practice.value,
        thNote: stu.cp1.practice.note ?? "",
        nl: stu.cp1.competency.value,
        nlNote: stu.cp1.competency.note ?? "",
        total: stu.cp1.total,
        chartAvg: stu.cp1.chartAvg,
      },
      cp2: {
        lt: stu.cp2.theory.value,
        ltNote: stu.cp2.theory.note ?? "",
        th: stu.cp2.practice.value,
        thNote: stu.cp2.practice.note ?? "",
        nl: stu.cp2.competency.value,
        nlNote: stu.cp2.competency.note ?? "",
        total: stu.cp2.total,
        chartAvg: stu.cp2.chartAvg,
      },
      final: {
        sp: stu.final.product.value,
        spNote: stu.final.product.note ?? "",
        nl: stu.final.competency.value,
        nlNote: stu.final.competency.note ?? "",
        total: stu.final.total,
        chartAvg: stu.final.chartAvg,
      },
      tbck: stu.tbck,
      xepLoai: stu.xepLoai,
      hang: stu.hang,
      rankCode: stu.rankCode,
      hasMissingOrZeroComponent: stu.hasMissingOrZeroComponent,
    })),
  };
  return calculateSha256(JSON.stringify(canonicalPayload));
}

function computeNextApprovalAndSyncState(
  current: ClassReportCardRecord,
  newHash: string
): {
  nextStatus: ReportCardApprovalStatus;
  nextSyncStatus: TeachingReportCardSyncStatus;
  nextContentHash: string;
} {
  let nextStatus: ReportCardApprovalStatus = current.status;
  let nextSyncStatus: TeachingReportCardSyncStatus = current.teachingSyncStatus;
  let nextContentHash = current.contentHash;

  const hasExistingApprovalOrSync =
    Boolean(current.contentHash) ||
    current.status === "APPROVED" ||
    current.status === "VERIFIED" ||
    current.status === "FAILED";

  if (hasExistingApprovalOrSync && newHash !== current.contentHash) {
    nextStatus = "WAITING_APPROVAL";
    nextContentHash = "";
    if (current.teachingSyncStatus === "VERIFIED") {
      nextSyncStatus = "OUT_OF_SYNC";
    } else if (current.teachingSyncStatus === "SYNCING") {
      nextSyncStatus = "FAILED";
    }
  }

  return { nextStatus, nextSyncStatus, nextContentHash };
}

export const reportCardRepo = {
  findOne(classId: string): ClassReportCardRecord | undefined {
    const normalizedClassId = String(classId || "").trim().toUpperCase();
    if (!normalizedClassId) return undefined;
    const db = getDb();
    return db
      .prepare(`SELECT * FROM class_report_cards WHERE classId = ?`)
      .get(normalizedClassId) as ClassReportCardRecord | undefined;
  },

  getOrInit(classId: string): ClassReportCardRecord {
    const normalizedClassId = String(classId || "").trim().toUpperCase();
    if (!normalizedClassId) {
      throw new Error("Thiếu mã lớp (classId) khi khởi tạo Phiếu Điểm Tổng Kết.");
    }
    const existing = this.findOne(normalizedClassId);
    if (existing) return existing;

    const db = getDb();
    db.prepare(
      `INSERT INTO class_report_cards (
        classId, classCode, lmsSnapshotJson, manualOverridesJson, selectedBtvnSessionsJson,
        draftVersion, status, contentHash, teachingSyncStatus
      ) VALUES (?, ?, '{}', '{}', '[]', 1, 'DRAFT', '', 'NOT_SYNCED')
      ON CONFLICT(classId) DO NOTHING`
    ).run(normalizedClassId, normalizedClassId);

    return this.findOne(normalizedClassId)!;
  },

  /**
   * Saves a fresh LMS snapshot while strictly preserving all teacher manual overrides (`manualOverridesJson`).
   * Validates snapshot class identity and automatically detects drift against previously approved/verified contentHash.
   */
  saveLmsSnapshot(
    classId: string,
    snapshot: ClassReportCardLmsSnapshot
  ): ClassReportCardRecord {
    const normalizedClassId = String(classId || "").trim().toUpperCase();
    if (!normalizedClassId) {
      throw new Error("Thiếu mã lớp (classId) khi lưu dữ liệu điểm LMS.");
    }
    if (!snapshot || typeof snapshot !== "object") {
      throw new Error("Dữ liệu snapshot LMS không hợp lệ.");
    }

    const snapClassId = String(snapshot.classId || "").trim().toUpperCase();
    const snapClassCode = String(snapshot.classCode || "").trim().toUpperCase();
    if (snapClassId && snapClassId !== normalizedClassId) {
      throw new Error(
        `[reportCardRepo.saveLmsSnapshot] Sai lệch mã lớp: tham số classId='${normalizedClassId}' nhưng snapshot.classId='${snapClassId}'.`
      );
    }
    if (snapClassCode && snapClassCode !== normalizedClassId) {
      throw new Error(
        `[reportCardRepo.saveLmsSnapshot] Sai lệch mã lớp: tham số classId='${normalizedClassId}' nhưng snapshot.classCode='${snapClassCode}'.`
      );
    }

    const db = getDb();
    const tx = db.transaction(() => {
      const current = this.getOrInit(normalizedClassId);
      if (current.status === "SAVING" || current.teachingSyncStatus === "SYNCING") {
        throw new Error(
          `[reportCardRepo.saveLmsSnapshot] Phiếu điểm lớp ${normalizedClassId} đang đồng bộ lên Teaching (SAVING). Không thể ghi đè snapshot lúc này.`
        );
      }

      const existingOverrides = parseManualOverridesMap(current.manualOverridesJson);

      const cleanSnapshot: ClassReportCardLmsSnapshot = {
        ...snapshot,
        classId: normalizedClassId,
        classCode: normalizedClassId,
        isRobotics: Boolean(snapshot.isRobotics ?? isRoboticsClassCode(normalizedClassId)),
      };

      let selectedSessions: number[] = [];
      try {
        const parsedSel = JSON.parse(current.selectedBtvnSessionsJson || "[]");
        if (Array.isArray(parsedSel) && parsedSel.length > 0) {
          const validSet = new Set(cleanSnapshot.btvnSessions.map((s) => s.sessionNumber));
          selectedSessions = parsedSel
            .map((n) => Number(n))
            .filter((n) => Number.isInteger(n) && validSet.has(n));
        }
      } catch {
        selectedSessions = [];
      }
      if (selectedSessions.length === 0) {
        selectedSessions = cleanSnapshot.btvnSessions.map((s) => s.sessionNumber);
      }

      const newHash = computeReportCardContentHash(cleanSnapshot, existingOverrides);
      const { nextStatus, nextSyncStatus, nextContentHash } =
        computeNextApprovalAndSyncState(current, newHash);

      db.prepare(
        `UPDATE class_report_cards
         SET classCode = ?,
             lmsSnapshotJson = ?,
             selectedBtvnSessionsJson = ?,
             draftVersion = draftVersion + 1,
             status = ?,
             contentHash = ?,
             teachingSyncStatus = ?,
             errorMessage = NULL,
             updatedAt = datetime('now', 'localtime')
         WHERE classId = ?`
      ).run(
        cleanSnapshot.classCode,
        JSON.stringify(cleanSnapshot),
        JSON.stringify(selectedSessions),
        nextStatus,
        nextContentHash,
        nextSyncStatus,
        normalizedClassId
      );
    });

    tx();
    return this.findOne(normalizedClassId)!;
  },

  /**
   * Saves or updates a single manual score override (or batch of overrides) with atomic optimistic locking
   * and strict raw/norm/max score validation.
   */
  saveManualOverrides(params: {
    classId: string;
    expectedVersion?: number;
    updates: Array<{
      studentId: string;
      fieldKey: string;
      normScore: number | null;
      rawScore?: number | null;
      maxScore?: number;
      note?: string;
    }>;
  }): {
    success: boolean;
    conflict?: boolean;
    currentVersion?: number;
    error?: string;
    record: ClassReportCardRecord;
  } {
    const normalizedClassId = String(params.classId || "").trim().toUpperCase();
    if (!normalizedClassId) {
      throw new Error("Thiếu mã lớp (classId).");
    }

    const db = getDb();
    const tx = db.transaction(
      (): {
        success: boolean;
        conflict?: boolean;
        currentVersion?: number;
        error?: string;
        record: ClassReportCardRecord;
      } => {
        const current = this.getOrInit(normalizedClassId);

        if (current.status === "SAVING" || current.teachingSyncStatus === "SYNCING") {
          return {
            success: false,
            conflict: true,
            currentVersion: current.draftVersion,
            error: `Phiếu điểm lớp ${normalizedClassId} đang đồng bộ lên Teaching (SAVING). Vui lòng chờ hoàn tất trước khi chỉnh sửa.`,
            record: current,
          };
        }

        if (
          params.expectedVersion === undefined ||
          params.expectedVersion === null ||
          !Number.isInteger(Number(params.expectedVersion)) ||
          Number(params.expectedVersion) < 1
        ) {
          return {
            success: false,
            currentVersion: current.draftVersion,
            error: "Thiếu phiên bản dữ liệu hợp lệ (expectedVersion).",
            record: current,
          };
        }

        const expectedVer = Number(params.expectedVersion);
        if (expectedVer !== Number(current.draftVersion)) {
          return {
            success: false,
            conflict: true,
            currentVersion: current.draftVersion,
            error: `Dữ liệu phiếu điểm lớp ${normalizedClassId} đã thay đổi ở phiên khác (v${current.draftVersion}). Vui lòng tải lại trước khi lưu.`,
            record: current,
          };
        }

        if (!Array.isArray(params.updates) || params.updates.length === 0) {
          return {
            success: false,
            currentVersion: current.draftVersion,
            error: "Danh sách ô điểm cần cập nhật trống.",
            record: current,
          };
        }

        const snapshot = parseReportCardLmsSnapshot(current.lmsSnapshotJson, normalizedClassId);
        const validStudentIds = new Set(
          (snapshot?.students || []).map((s) => String(s.studentId || "").trim())
        );
        for (const st of studentRepo.findByClass(normalizedClassId, false)) {
          validStudentIds.add(st.studentId);
        }

        const overrides = parseManualOverridesMap(current.manualOverridesJson);
        const nowIso = new Date().toISOString();

        for (const item of params.updates) {
          const studentId = String(item.studentId || "").trim();
          const fieldKey = String(item.fieldKey || "").trim();
          if (!studentId) {
            return {
              success: false,
              currentVersion: current.draftVersion,
              error: "Thiếu mã học viên (studentId) khi cập nhật điểm.",
              record: current,
            };
          }
          if (validStudentIds.size > 0 && !validStudentIds.has(studentId)) {
            return {
              success: false,
              currentVersion: current.draftVersion,
              error: `Học viên '${studentId}' không thuộc danh sách lớp ${normalizedClassId}.`,
              record: current,
            };
          }
          if (!isValidOverrideFieldKey(fieldKey)) {
            return {
              success: false,
              currentVersion: current.draftVersion,
              error: `Trường điểm '${fieldKey}' không hợp lệ.`,
              record: current,
            };
          }

          const btvnMatch = /^btvn_(\d+)_(theory|practice)$/.exec(fieldKey);
          const isStageField = !btvnMatch;

          let effectiveMaxScore = 5;
          if (isStageField) {
            if (
              item.maxScore !== undefined &&
              item.maxScore !== null &&
              (typeof item.maxScore !== "number" ||
                !Number.isFinite(item.maxScore) ||
                item.maxScore !== 5)
            ) {
              return {
                success: false,
                currentVersion: current.draftVersion,
                error: `Trường điểm giai đoạn '${fieldKey}' chỉ sử dụng thang điểm tối đa là 5 (nhận được maxScore=${item.maxScore}).`,
                record: current,
              };
            }
          } else {
            const sessionNum = Number(btvnMatch![1]);
            const kind = btvnMatch![2] as "theory" | "practice";
            if (item.maxScore !== undefined) {
              if (
                item.maxScore === null ||
                typeof item.maxScore !== "number" ||
                !Number.isFinite(item.maxScore) ||
                item.maxScore <= 0
              ) {
                return {
                  success: false,
                  currentVersion: current.draftVersion,
                  error: `Thang điểm tối đa (maxScore) của '${fieldKey}' không hợp lệ (${item.maxScore}).`,
                  record: current,
                };
              }
              effectiveMaxScore = item.maxScore;
            } else {
              const stuSnap = (snapshot?.students || []).find(
                (s) => String(s.studentId || "").trim() === studentId
              );
              const cellSnap = stuSnap?.btvnScores?.[sessionNum];
              const sessMeta = (snapshot?.btvnSessions || []).find(
                (s) => s.sessionNumber === sessionNum
              );
              const fallbackMax =
                kind === "theory"
                  ? cellSnap?.theoryMax ?? sessMeta?.maxTheoryScore ?? 100
                  : cellSnap?.practiceMax ?? sessMeta?.maxPracticeScore ?? 100;
              effectiveMaxScore =
                typeof fallbackMax === "number" && Number.isFinite(fallbackMax) && fallbackMax > 0
                  ? fallbackMax
                  : 100;
            }
          }

          let normalizedNorm: number | null = null;
          let normalizedRaw: number | null = null;

          if (item.normScore === null) {
            if (item.rawScore !== undefined && item.rawScore !== null) {
              return {
                success: false,
                currentVersion: current.draftVersion,
                error: `Không thể truyền điểm gốc (rawScore=${item.rawScore}) khi điểm quy đổi (normScore) là null cho '${fieldKey}'.`,
                record: current,
              };
            }
            normalizedNorm = null;
            normalizedRaw = null;
          } else {
            if (
              typeof item.normScore !== "number" ||
              !Number.isFinite(item.normScore) ||
              item.normScore < 0 ||
              item.normScore > 5
            ) {
              return {
                success: false,
                currentVersion: current.draftVersion,
                error: `Điểm quy đổi thang 5 của '${fieldKey}' (${item.normScore}) không hợp lệ (yêu cầu từ 0 đến 5).`,
                record: current,
              };
            }
            normalizedNorm = round2(item.normScore);

            if (item.rawScore !== undefined) {
              if (
                item.rawScore === null ||
                typeof item.rawScore !== "number" ||
                !Number.isFinite(item.rawScore) ||
                item.rawScore < 0 ||
                item.rawScore > effectiveMaxScore
              ) {
                return {
                  success: false,
                  currentVersion: current.draftVersion,
                  error: `Điểm gốc (rawScore=${item.rawScore}) của '${fieldKey}' không hợp lệ (yêu cầu trong khoảng 0 đến ${effectiveMaxScore}).`,
                  record: current,
                };
              }
              const expectedNormFromRaw =
                effectiveMaxScore === 5
                  ? round2(item.rawScore)
                  : normalizeScoreToScale5(item.rawScore, effectiveMaxScore);
              if (expectedNormFromRaw !== normalizedNorm) {
                return {
                  success: false,
                  currentVersion: current.draftVersion,
                  error: `Điểm gốc (${item.rawScore}/${effectiveMaxScore} -> ${expectedNormFromRaw}) mâu thuẫn với điểm thang 5 (${normalizedNorm}) ở '${fieldKey}'.`,
                  record: current,
                };
              }
              normalizedRaw = round2(item.rawScore);
            } else {
              normalizedRaw =
                effectiveMaxScore === 5
                  ? normalizedNorm
                  : round2((normalizedNorm / 5) * effectiveMaxScore);
            }
          }

          const key = makeOverrideKey(studentId, fieldKey);
          overrides[key] = {
            studentId,
            fieldKey,
            normScore: normalizedNorm,
            rawScore: normalizedRaw,
            maxScore: effectiveMaxScore,
            note: typeof item.note === "string" ? item.note : undefined,
            updatedAt: nowIso,
          };
        }

        const newHash = computeReportCardContentHash(snapshot, overrides);
        const { nextStatus, nextSyncStatus, nextContentHash } =
          computeNextApprovalAndSyncState(current, newHash);

        const info = db
          .prepare(
            `UPDATE class_report_cards
             SET manualOverridesJson = ?,
                 draftVersion = draftVersion + 1,
                 status = ?,
                 contentHash = ?,
                 teachingSyncStatus = ?,
                 errorMessage = NULL,
                 updatedAt = datetime('now', 'localtime')
             WHERE classId = ? AND draftVersion = ?`
          )
          .run(
            JSON.stringify(overrides),
            nextStatus,
            nextContentHash,
            nextSyncStatus,
            normalizedClassId,
            expectedVer
          );

        if (info.changes !== 1) {
          const latest = this.getOrInit(normalizedClassId);
          return {
            success: false,
            conflict: true,
            currentVersion: latest.draftVersion,
            error: `Dữ liệu phiếu điểm lớp ${normalizedClassId} đã thay đổi đồng thời (v${latest.draftVersion}). Vui lòng tải lại.`,
            record: latest,
          };
        }

        return {
          success: true,
          record: this.findOne(normalizedClassId)!,
        };
      }
    );

    return tx();
  },

  /**
   * Restores overridden cells back to original LMS values with atomic optimistic locking.
   * If `studentId` and `fieldKey` are given, restores that single cell.
   * If only `studentId` is given, restores all cells for that student.
   * If `studentId === "*"`, restores all cells for the entire class.
   */
  restoreLmsValues(params: {
    classId: string;
    expectedVersion?: number;
    studentId: string;
    fieldKey?: string;
  }): {
    success: boolean;
    conflict?: boolean;
    currentVersion?: number;
    error?: string;
    record: ClassReportCardRecord;
  } {
    const normalizedClassId = String(params.classId || "").trim().toUpperCase();
    if (!normalizedClassId) {
      throw new Error("Thiếu mã lớp (classId).");
    }

    const db = getDb();
    const tx = db.transaction(
      (): {
        success: boolean;
        conflict?: boolean;
        currentVersion?: number;
        error?: string;
        record: ClassReportCardRecord;
      } => {
        const current = this.getOrInit(normalizedClassId);

        if (current.status === "SAVING" || current.teachingSyncStatus === "SYNCING") {
          return {
            success: false,
            conflict: true,
            currentVersion: current.draftVersion,
            error: `Phiếu điểm lớp ${normalizedClassId} đang đồng bộ lên Teaching (SAVING). Không thể khôi phục điểm lúc này.`,
            record: current,
          };
        }

        if (
          params.expectedVersion === undefined ||
          params.expectedVersion === null ||
          !Number.isInteger(Number(params.expectedVersion)) ||
          Number(params.expectedVersion) < 1
        ) {
          return {
            success: false,
            currentVersion: current.draftVersion,
            error: "Thiếu phiên bản dữ liệu hợp lệ (expectedVersion).",
            record: current,
          };
        }

        const expectedVer = Number(params.expectedVersion);
        if (expectedVer !== Number(current.draftVersion)) {
          return {
            success: false,
            conflict: true,
            currentVersion: current.draftVersion,
            error: `Dữ liệu phiếu điểm lớp ${normalizedClassId} đã thay đổi (v${current.draftVersion}). Vui lòng tải lại.`,
            record: current,
          };
        }

        const overrides = parseManualOverridesMap(current.manualOverridesJson);
        const stuId = String(params.studentId || "").trim();
        const fKey = params.fieldKey ? String(params.fieldKey).trim() : undefined;

        if (stuId === "*") {
          for (const k of Object.keys(overrides)) {
            delete overrides[k];
          }
        } else if (fKey) {
          delete overrides[makeOverrideKey(stuId, fKey)];
        } else {
          for (const [k, v] of Object.entries(overrides)) {
            if (v.studentId === stuId) {
              delete overrides[k];
            }
          }
        }

        const snapshot = parseReportCardLmsSnapshot(current.lmsSnapshotJson, normalizedClassId);
        const newHash = computeReportCardContentHash(snapshot, overrides);
        const { nextStatus, nextSyncStatus, nextContentHash } =
          computeNextApprovalAndSyncState(current, newHash);

        const info = db
          .prepare(
            `UPDATE class_report_cards
             SET manualOverridesJson = ?,
                 draftVersion = draftVersion + 1,
                 status = ?,
                 contentHash = ?,
                 teachingSyncStatus = ?,
                 errorMessage = NULL,
                 updatedAt = datetime('now', 'localtime')
             WHERE classId = ? AND draftVersion = ?`
          )
          .run(
            JSON.stringify(overrides),
            nextStatus,
            nextContentHash,
            nextSyncStatus,
            normalizedClassId,
            expectedVer
          );

        if (info.changes !== 1) {
          const latest = this.getOrInit(normalizedClassId);
          return {
            success: false,
            conflict: true,
            currentVersion: latest.draftVersion,
            error: `Dữ liệu phiếu điểm lớp ${normalizedClassId} đã thay đổi đồng thời (v${latest.draftVersion}). Vui lòng tải lại.`,
            record: latest,
          };
        }

        return {
          success: true,
          record: this.findOne(normalizedClassId)!,
        };
      }
    );

    return tx();
  },

  approveReportCard(
    classId: string,
    expectedVersion: number
  ): {
    success: boolean;
    conflict?: boolean;
    currentVersion?: number;
    error?: string;
    record: ClassReportCardRecord;
  } {
    const normalizedClassId = String(classId || "").trim().toUpperCase();
    if (!normalizedClassId) {
      throw new Error("Thiếu mã lớp (classId).");
    }

    const db = getDb();
    const tx = db.transaction(
      (): {
        success: boolean;
        conflict?: boolean;
        currentVersion?: number;
        error?: string;
        record: ClassReportCardRecord;
      } => {
        const current = this.getOrInit(normalizedClassId);

        if (current.status === "SAVING" || current.teachingSyncStatus === "SYNCING") {
          return {
            success: false,
            conflict: true,
            currentVersion: current.draftVersion,
            error: `Phiếu điểm lớp ${normalizedClassId} đang đồng bộ lên Teaching (SAVING). Vui lòng chờ hoàn tất.`,
            record: current,
          };
        }

        if (
          expectedVersion === undefined ||
          expectedVersion === null ||
          !Number.isInteger(Number(expectedVersion)) ||
          Number(expectedVersion) < 1
        ) {
          return {
            success: false,
            currentVersion: current.draftVersion,
            error: "Thiếu phiên bản dữ liệu hợp lệ (expectedVersion) khi duyệt phiếu điểm.",
            record: current,
          };
        }

        const expectedVer = Number(expectedVersion);
        if (expectedVer !== Number(current.draftVersion)) {
          return {
            success: false,
            conflict: true,
            currentVersion: current.draftVersion,
            error: `Bản nháp phiếu điểm lớp ${normalizedClassId} đã thay đổi (v${current.draftVersion}). Vui lòng kiểm tra lại trước khi Duyệt.`,
            record: current,
          };
        }

        const snapshot = parseReportCardLmsSnapshot(current.lmsSnapshotJson, normalizedClassId);
        if (!snapshot || !Array.isArray(snapshot.students) || snapshot.students.length === 0) {
          return {
            success: false,
            currentVersion: current.draftVersion,
            error: `Lớp ${normalizedClassId} chưa có dữ liệu bảng điểm để duyệt.`,
            record: current,
          };
        }

        const overrides = parseManualOverridesMap(current.manualOverridesJson);
        const hash = computeReportCardContentHash(snapshot, overrides);

        const info = db
          .prepare(
            `UPDATE class_report_cards
             SET status = 'APPROVED',
                 contentHash = ?,
                 errorMessage = NULL,
                 updatedAt = datetime('now', 'localtime')
             WHERE classId = ? AND draftVersion = ?`
          )
          .run(hash, normalizedClassId, expectedVer);

        if (info.changes !== 1) {
          const latest = this.getOrInit(normalizedClassId);
          return {
            success: false,
            conflict: true,
            currentVersion: latest.draftVersion,
            error: `Bản nháp phiếu điểm lớp ${normalizedClassId} đã thay đổi đồng thời (v${latest.draftVersion}). Vui lòng kiểm tra lại trước khi Duyệt.`,
            record: latest,
          };
        }

        return {
          success: true,
          record: this.findOne(normalizedClassId)!,
        };
      }
    );

    return tx();
  },

  markSyncingTeaching(
    classId: string,
    expectedHash: string,
    expectedVersion?: number
  ): ClassReportCardRecord {
    const normalizedClassId = String(classId || "").trim().toUpperCase();
    const db = getDb();
    const tx = db.transaction(
      (): { ok: true; record: ClassReportCardRecord } | { ok: false; errorMsg: string } => {
        const current = this.getOrInit(normalizedClassId);
        if (
          expectedVersion !== undefined &&
          current.draftVersion !== expectedVersion
        ) {
          return {
            ok: false,
            errorMsg: `[reportCardRepo.markSyncingTeaching] Phiên bản phiếu điểm lớp ${normalizedClassId} đã thay đổi (v${current.draftVersion} !== v${expectedVersion}).`,
          };
        }
        const snapshot = parseReportCardLmsSnapshot(current.lmsSnapshotJson, normalizedClassId);
        const overrides = parseManualOverridesMap(current.manualOverridesJson);
        const liveHash = computeReportCardContentHash(snapshot, overrides);

        if (
          !expectedHash ||
          liveHash !== expectedHash ||
          current.contentHash !== expectedHash ||
          (current.status !== "APPROVED" &&
            current.status !== "VERIFIED" &&
            current.status !== "FAILED")
        ) {
          const nextSyncStatus: TeachingReportCardSyncStatus =
            current.teachingSyncStatus === "VERIFIED"
              ? "OUT_OF_SYNC"
              : current.teachingSyncStatus === "SYNCING"
              ? "FAILED"
              : current.teachingSyncStatus;
          db.prepare(
            `UPDATE class_report_cards
             SET status = 'WAITING_APPROVAL',
                 contentHash = '',
                 teachingSyncStatus = ?,
                 errorMessage = ?,
                 updatedAt = datetime('now', 'localtime')
             WHERE classId = ?`
          ).run(
            nextSyncStatus,
            "Nội dung phiếu điểm đã thay đổi hoặc chưa được duyệt. Vui lòng kiểm tra và bấm Duyệt lại.",
            normalizedClassId
          );
          return {
            ok: false,
            errorMsg: `[reportCardRepo.markSyncingTeaching] Sai lệch contentHash hoặc trạng thái duyệt của lớp ${normalizedClassId}. Đã chặn đẩy lên Teaching.`,
          };
        }

        db.prepare(
          `UPDATE class_report_cards
           SET status = 'SAVING',
               teachingSyncStatus = 'SYNCING',
               errorMessage = NULL,
               updatedAt = datetime('now', 'localtime')
           WHERE classId = ?`
        ).run(normalizedClassId);

        return { ok: true, record: this.findOne(normalizedClassId)! };
      }
    );

    const res = tx();
    if (!res.ok) {
      throw new Error(res.errorMsg);
    }
    return res.record;
  },

  markTeachingVerified(
    classId: string,
    expectedHash: string,
    verifiedSnapshot: unknown,
    expectedVersion?: number
  ): ClassReportCardRecord {
    const normalizedClassId = String(classId || "").trim().toUpperCase();
    const db = getDb();
    const tx = db.transaction(
      (): { ok: true; record: ClassReportCardRecord } | { ok: false; errorMsg: string } => {
        const current = this.getOrInit(normalizedClassId);
        const snapshot = parseReportCardLmsSnapshot(current.lmsSnapshotJson, normalizedClassId);
        const overrides = parseManualOverridesMap(current.manualOverridesJson);
        const liveHash = computeReportCardContentHash(snapshot, overrides);

        if (!expectedHash || liveHash !== expectedHash || current.contentHash !== expectedHash) {
          const nextSyncStatus: TeachingReportCardSyncStatus =
            current.teachingSyncStatus === "VERIFIED" ? "OUT_OF_SYNC" : "FAILED";
          db.prepare(
            `UPDATE class_report_cards
             SET status = 'WAITING_APPROVAL',
                 contentHash = '',
                 teachingSyncStatus = ?,
                 errorMessage = ?,
                 updatedAt = datetime('now', 'localtime')
             WHERE classId = ?`
          ).run(
            nextSyncStatus,
            "Nội dung phiếu điểm đã thay đổi trong quá trình đồng bộ Teaching. Vui lòng kiểm tra và bấm Duyệt lại.",
            normalizedClassId
          );
          return {
            ok: false,
            errorMsg: `[reportCardRepo.markTeachingVerified] Sai lệch contentHash của lớp ${normalizedClassId} khi xác nhận đồng bộ Teaching.`,
          };
        }

        if (
          expectedVersion !== undefined &&
          current.draftVersion !== expectedVersion
        ) {
          return {
            ok: false,
            errorMsg: `[reportCardRepo.markTeachingVerified] Phiên bản phiếu điểm lớp ${normalizedClassId} đã thay đổi trong khi đồng bộ (v${current.draftVersion} !== v${expectedVersion}).`,
          };
        }

        if (
          current.status !== "SAVING" ||
          current.teachingSyncStatus !== "SYNCING"
        ) {
          return {
            ok: false,
            errorMsg: `[reportCardRepo.markTeachingVerified] Trạng thái lớp ${normalizedClassId} không còn ở SAVING/SYNCING (status=${current.status}, sync=${current.teachingSyncStatus}). Chặn ghi đè VERIFIED.`,
          };
        }

        const updateRes = db.prepare(
          `UPDATE class_report_cards
           SET status = 'VERIFIED',
               teachingSyncStatus = 'VERIFIED',
               teachingSyncedAt = datetime('now', 'localtime'),
               teachingVerifiedSnapshotJson = ?,
               errorMessage = NULL,
               updatedAt = datetime('now', 'localtime')
           WHERE classId = ? AND status = 'SAVING' AND teachingSyncStatus = 'SYNCING'`
        ).run(JSON.stringify(verifiedSnapshot ?? {}), normalizedClassId);

        if (updateRes.changes !== 1) {
          return {
            ok: false,
            errorMsg: `[reportCardRepo.markTeachingVerified] Không thể cập nhật VERIFIED do trạng thái SAVING/SYNCING của lớp ${normalizedClassId} đã thay đổi.`,
          };
        }

        return { ok: true, record: this.findOne(normalizedClassId)! };
      }
    );

    const res = tx();
    if (!res.ok) {
      throw new Error(res.errorMsg);
    }
    return res.record;
  },

  markTeachingSyncFailed(classId: string, errorMessage: string): ClassReportCardRecord {
    const normalizedClassId = String(classId || "").trim().toUpperCase();
    const db = getDb();
    const tx = db.transaction(() => {
      const current = this.getOrInit(normalizedClassId);
      const snapshot = parseReportCardLmsSnapshot(current.lmsSnapshotJson, normalizedClassId);
      const overrides = parseManualOverridesMap(current.manualOverridesJson);
      const liveHash = computeReportCardContentHash(snapshot, overrides);
      const hashStillMatches = Boolean(current.contentHash) && liveHash === current.contentHash;

      db.prepare(
        `UPDATE class_report_cards
         SET status = ?,
             contentHash = ?,
             teachingSyncStatus = 'FAILED',
             errorMessage = ?,
             updatedAt = datetime('now', 'localtime')
         WHERE classId = ?`
      ).run(
        hashStillMatches ? "FAILED" : "WAITING_APPROVAL",
        hashStillMatches ? current.contentHash : "",
        errorMessage,
        normalizedClassId
      );

      return this.findOne(normalizedClassId)!;
    });

    return tx();
  },
};

/**
 * Đồng bộ trực tiếp điểm LT/TH vừa lưu hoặc khôi phục (`↺ LMS`) ở trang Nhận xét buổi học
 * sang `class_report_cards.lmsSnapshotJson` nếu lớp đó đã có bản quét Phiếu điểm,
 * bảo đảm `draftVersion` tăng và trạng thái `APPROVED` tự hạ về `WAITING_APPROVAL` theo Rule 4.
 */
export function syncCheckpointScoresIntoExistingReportCard(
  classId: string,
  cpStage: 1 | 2,
  scoresByStudentId: Record<
    string,
    {
      theoryScore?: number | null;
      practiceScore?: number | null;
      syncTheory?: boolean;
      syncPractice?: boolean;
    }
  >
): boolean {
  const normalizedClassId = String(classId || "").trim().toUpperCase();
  if (!normalizedClassId || (cpStage !== 1 && cpStage !== 2)) return false;
  const studentEntries = Object.entries(scoresByStudentId || {});
  if (studentEntries.length === 0) return false;

  const existingRc = reportCardRepo.findOne(normalizedClassId);
  if (
    !existingRc ||
    !existingRc.lmsSnapshotJson ||
    existingRc.lmsSnapshotJson.trim() === "{}" ||
    existingRc.status === "SAVING" ||
    existingRc.teachingSyncStatus === "SYNCING"
  ) {
    return false;
  }

  let rawSnap: any = null;
  try {
    rawSnap = JSON.parse(existingRc.lmsSnapshotJson);
  } catch {
    return false;
  }
  if (!rawSnap || typeof rawSnap !== "object" || !Array.isArray(rawSnap.students)) {
    return false;
  }

  const updateMap = new Map(studentEntries);
  let anyUpdated = false;
  const nextStudents = rawSnap.students.map((st: any) => {
    if (!st || typeof st !== "object") return st;
    const candidateKeys = [
      String(st.studentId || "").trim(),
      String(st.crmStudentId || "").trim(),
      String(st.studentUid || "").trim(),
      String(st.lmsStudentUid || "").trim(),
      buildNormalizedStudentSlugKey(normalizedClassId, st.fullName),
    ].filter(Boolean);

    let matchedUpdate:
      | {
          theoryScore?: number | null;
          practiceScore?: number | null;
          syncTheory?: boolean;
          syncPractice?: boolean;
        }
      | undefined;
    for (const k of candidateKeys) {
      matchedUpdate = updateMap.get(k);
      if (matchedUpdate) break;
    }
    if (!matchedUpdate) return st;

    const prevStage = st.stageScores && typeof st.stageScores === "object" ? st.stageScores : {};
    const nextStage = { ...prevStage };
    const tKey = cpStage === 1 ? "cp1Theory" : "cp2Theory";
    const pKey = cpStage === 1 ? "cp1Practice" : "cp2Practice";
    let changed = false;

    if (matchedUpdate.syncTheory !== false && matchedUpdate.theoryScore !== undefined) {
      const targetT =
        matchedUpdate.theoryScore === null
          ? null
          : normalizeManualCheckpointScore5(matchedUpdate.theoryScore);
      if ((nextStage[tKey] ?? null) !== targetT) {
        nextStage[tKey] = targetT;
        changed = true;
      }
    }
    if (matchedUpdate.syncPractice !== false && matchedUpdate.practiceScore !== undefined) {
      const targetP =
        matchedUpdate.practiceScore === null
          ? null
          : normalizeManualCheckpointScore5(matchedUpdate.practiceScore);
      if ((nextStage[pKey] ?? null) !== targetP) {
        nextStage[pKey] = targetP;
        changed = true;
      }
    }

    if (!changed) return st;
    anyUpdated = true;
    return {
      ...st,
      stageScores: nextStage,
    };
  });

  if (!anyUpdated) return false;

  reportCardRepo.saveLmsSnapshot(normalizedClassId, {
    classId: normalizedClassId,
    classCode: String(rawSnap.classCode || normalizedClassId).trim().toUpperCase(),
    ...(rawSnap.lmsClassId ? { lmsClassId: String(rawSnap.lmsClassId) } : {}),
    isRobotics: Boolean(rawSnap.isRobotics ?? isRoboticsClassCode(normalizedClassId)),
    btvnSessions: Array.isArray(rawSnap.btvnSessions) ? rawSnap.btvnSessions : [],
    students: nextStudents,
    scrapedAt: String(rawSnap.scrapedAt || ""),
  });
  return true;
}

/**
 * Đồng bộ dữ liệu Checkpoint (`cp1Competency`/`cp2Competency` + `cp1Theory`/`cp1Practice`/`cp2Theory`/`cp2Practice`)
 * từ các bản ghi `session_feedbacks` đã `VERIFIED` sang `class_report_cards.lmsSnapshotJson`.
 * Trả `false` và KHÔNG ghi DB (không hạ `APPROVED`) nếu dữ liệu thực tế trên snapshot đã khớp 100%.
 */
export function syncVerifiedCheckpointToReportCardSnapshot(classId: string): boolean {
  const normalizedClassId = String(classId || "").trim().toUpperCase();
  if (!normalizedClassId) return false;

  const existingRc = reportCardRepo.findOne(normalizedClassId);
  if (
    !existingRc ||
    !existingRc.lmsSnapshotJson ||
    existingRc.lmsSnapshotJson.trim() === "{}" ||
    existingRc.status === "SAVING" ||
    existingRc.teachingSyncStatus === "SYNCING"
  ) {
    return false;
  }

  let rawSnap: any = null;
  try {
    rawSnap = JSON.parse(existingRc.lmsSnapshotJson);
  } catch {
    return false;
  }
  if (!rawSnap || typeof rawSnap !== "object" || !Array.isArray(rawSnap.students) || rawSnap.students.length === 0) {
    return false;
  }

  const db = getDb();
  const isLego = isLegoRoboticsClassCode(normalizedClassId);
  const isRobotics = Boolean(rawSnap.isRobotics ?? isRoboticsClassCode(normalizedClassId));
  const cp1Sess = isLego ? 5 : isRobotics ? 4 : 5;
  const cp2Sess = isLego ? 9 : isRobotics ? 8 : 9;

  const fbRows = db
    .prepare(
      `SELECT sessionId, studentId, status, checkpointDataJson
       FROM session_feedbacks
       WHERE classId = ? AND status = 'VERIFIED'
         AND checkpointDataJson IS NOT NULL AND checkpointDataJson != '' AND checkpointDataJson != '{}'`
    )
    .all(normalizedClassId) as Array<{
    sessionId: string;
    studentId: string;
    status: string;
    checkpointDataJson: string;
  }>;

  if (fbRows.length === 0) return false;

  const sessNumMap = new Map<string, number>();
  try {
    const sessRows = db
      .prepare(`SELECT sessionId, sessionNumber FROM classes_sessions WHERE classId = ?`)
      .all(normalizedClassId) as Array<{ sessionId: string; sessionNumber: number }>;
    for (const s of sessRows) {
      if (s?.sessionId && typeof s.sessionNumber === "number") {
        sessNumMap.set(s.sessionId, s.sessionNumber);
      }
    }
  } catch {}

  const verifiedByStage = new Map<
    string,
    {
      theoryScore: number | null;
      practiceScore: number | null;
      userEditedTheory: boolean;
      userEditedPractice: boolean;
      competencyAverage: number | null;
    }
  >();

  for (const row of fbRows) {
    let sNum = sessNumMap.get(row.sessionId) || 0;
    if (!sNum) {
      const m = String(row.sessionId || "").match(/(?:^|[_-])SESS(?:ION)?[_-]?0*(\d+)$/i);
      if (m) sNum = Number(m[1]);
    }
    const cpStage = sNum === cp1Sess ? 1 : sNum === cp2Sess ? 2 : 0;
    if (!cpStage) continue;

    let parsed: any = null;
    try {
      parsed = JSON.parse(row.checkpointDataJson);
    } catch {
      parsed = null;
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) continue;

    const sid = String(row.studentId || "").trim();
    if (!sid) continue;

    verifiedByStage.set(`${cpStage}:${sid}`, {
      theoryScore: normalizeManualCheckpointScore5(parsed.theoryScore),
      practiceScore: normalizeManualCheckpointScore5(parsed.practiceScore),
      userEditedTheory: Boolean(parsed.userEditedTheory),
      userEditedPractice: Boolean(parsed.userEditedPractice),
      competencyAverage: extractValidCheckpointCompetencyAverage(parsed, normalizedClassId, isLego),
    });
  }

  if (verifiedByStage.size === 0) return false;

  let anyUpdated = false;
  const nextStudents = rawSnap.students.map((st: any) => {
    if (!st || typeof st !== "object") return st;
    const candidateIds = [
      String(st.studentId || "").trim(),
      String(st.crmStudentId || "").trim(),
      String(st.studentUid || "").trim(),
      String(st.lmsStudentUid || "").trim(),
      buildNormalizedStudentSlugKey(normalizedClassId, st.fullName),
    ].filter(Boolean);

    let cp1Ver: ReturnType<typeof verifiedByStage.get> = undefined;
    let cp2Ver: ReturnType<typeof verifiedByStage.get> = undefined;
    for (const cid of candidateIds) {
      if (!cp1Ver) cp1Ver = verifiedByStage.get(`1:${cid}`);
      if (!cp2Ver) cp2Ver = verifiedByStage.get(`2:${cid}`);
      if (cp1Ver && cp2Ver) break;
    }
    if (!cp1Ver && !cp2Ver) return st;

    const prevStage = st.stageScores && typeof st.stageScores === "object" ? st.stageScores : {};
    const nextStage = { ...prevStage };
    let stuChanged = false;

    const applyStage = (
      ver: NonNullable<ReturnType<typeof verifiedByStage.get>> | undefined,
      tKey: "cp1Theory" | "cp2Theory",
      pKey: "cp1Practice" | "cp2Practice",
      cKey: "cp1Competency" | "cp2Competency"
    ) => {
      if (!ver) return;

      if (ver.competencyAverage !== null && (nextStage[cKey] ?? null) !== ver.competencyAverage) {
        nextStage[cKey] = ver.competencyAverage;
        stuChanged = true;
      }

      const applyTestScore = (
        key: "cp1Theory" | "cp2Theory" | "cp1Practice" | "cp2Practice",
        incoming: number | null,
        isManualEdited: boolean
      ) => {
        const currentVal =
          typeof nextStage[key] === "number" && Number.isFinite(nextStage[key])
            ? nextStage[key]
            : null;
        if (incoming === null) {
          if (isManualEdited && currentVal !== null) {
            nextStage[key] = null;
            stuChanged = true;
          }
          return;
        }
        if (currentVal === null) {
          nextStage[key] = incoming;
          stuChanged = true;
          return;
        }
        if (isManualEdited) {
          if (currentVal !== incoming) {
            nextStage[key] = incoming;
            stuChanged = true;
          }
          return;
        }
        // Preserve higher-precision 2dp LMS score (e.g., 3.75 vs 1dp 3.8) when not manually edited
        if (Math.round(currentVal * 10) / 10 !== Math.round(incoming * 10) / 10) {
          nextStage[key] = incoming;
          stuChanged = true;
        }
      };

      applyTestScore(tKey, ver.theoryScore, ver.userEditedTheory);
      applyTestScore(pKey, ver.practiceScore, ver.userEditedPractice);
    };

    applyStage(cp1Ver, "cp1Theory", "cp1Practice", "cp1Competency");
    applyStage(cp2Ver, "cp2Theory", "cp2Practice", "cp2Competency");

    if (!stuChanged) return st;
    anyUpdated = true;
    return {
      ...st,
      stageScores: nextStage,
    };
  });

  if (!anyUpdated) return false;

  reportCardRepo.saveLmsSnapshot(normalizedClassId, {
    classId: normalizedClassId,
    classCode: String(rawSnap.classCode || normalizedClassId).trim().toUpperCase(),
    ...(rawSnap.lmsClassId ? { lmsClassId: String(rawSnap.lmsClassId) } : {}),
    isRobotics,
    btvnSessions: Array.isArray(rawSnap.btvnSessions) ? rawSnap.btvnSessions : [],
    students: nextStudents,
    scrapedAt: String(rawSnap.scrapedAt || ""),
  });
  return true;
}

function resolveMatrixCheckpointColumnStageSqlite(col: {
  id?: string | null;
  title?: string | null;
  lessonType?: string | null;
}): 1 | 2 | null {
  const titleStr = String(col?.title || "").trim().normalize("NFC");
  const idStr = String(col?.id || "").trim();
  const typeUpper = String(col?.lessonType || "").trim().toUpperCase();
  const isCp =
    typeUpper === "CHECKPOINT" ||
    (Boolean(titleStr) &&
      !/^(?:homework|bài\s*tập|btvn|hw\s*\d+)(?:\b|\d)/i.test(titleStr) &&
      /(?:bài\s*kiểm\s*tra|kiểm\s*tra\s*định\s*kỳ|check\s*[-_]?\s*point|checkpoint|\bcp\s*[-_#]?\s*0?[12]\b)/i.test(
        titleStr
      ));
  if (!isCp) return null;
  const combined = `${titleStr} ${idStr}`.trim();
  if (
    /(?:checkpoint|check\s*[-_]?\s*point|cp|lần|định\s*kỳ(?:\s*lần)?)\s*[-_#]?\s*0?2\b/i.test(
      combined
    ) ||
    /(?:buổi|bài|session|slot|lesson)\s*0?(?:8|9)\b/i.test(titleStr)
  ) {
    return 2;
  }
  if (
    /(?:checkpoint|check\s*[-_]?\s*point|cp|lần|định\s*kỳ(?:\s*lần)?)\s*[-_#]?\s*0?1\b/i.test(
      combined
    ) ||
    /(?:buổi|bài|session|slot|lesson)\s*0?(?:4|5)\b/i.test(titleStr)
  ) {
    return 1;
  }
  return null;
}

/**
 * Khôi phục điểm LMS chuẩn 2 chữ số thập phân (2dp, vd `75/100 -> 3.75`) cho đúng học viên
 * khi giáo viên bấm `↺ LMS` trên trang Nhận xét buổi học, giữ nguyên mọi ưu tiên 2 tầng (`#tab-10 > 0` > `#tab-3 > 0` > chờ chấm `null`).
 */
export function resolveRestoredLmsCheckpointScores2dp(params: {
  classId: string;
  cpStage: 1 | 2;
  isRobotics: boolean;
  studentId: string;
  slotTheoryScore?: number | null;
  slotPracticeScore?: number | null;
}): { theoryScore: number | null; practiceScore: number | null } {
  const normClassId = String(params.classId || "").trim().toUpperCase();
  const targetStuId = String(params.studentId || "").trim();
  const slotLt = normalizeManualCheckpointScore5(params.slotTheoryScore);
  const slotTh = normalizeManualCheckpointScore5(params.slotPracticeScore);

  let subLt: number | null = null;
  let subTh: number | null = null;
  let waitingSub = false;

  if (!params.isRobotics && normClassId && targetStuId) {
    try {
      const cached = scoreMatrixRepo.findByClass(normClassId);
      const matrix = cached?.matrix;
      if (matrix && Array.isArray(matrix.columns) && Array.isArray(matrix.rows)) {
        const matchesCpStage = (col: any): boolean =>
          resolveMatrixCheckpointColumnStageSqlite({
            id: col?.lessonId || col?.columnId,
            title: col?.title,
            lessonType: col?.lessonType,
          }) === params.cpStage;
        const cpCol =
          matrix.columns.find(
            (col: any) =>
              String(col?.lessonType || "").trim().toUpperCase() === "CHECKPOINT" &&
              matchesCpStage(col)
          ) || matrix.columns.find((col: any) => matchesCpStage(col));
        if (cpCol?.columnId) {
          const colKey = String(cpCol.columnId);
          const matchedRow = matrix.rows.find((row: any) => {
            const sid = String(row?.studentId || "").trim();
            const uid = String(row?.studentUid || "").trim();
            const slug = buildNormalizedStudentSlugKey(normClassId, row?.fullName);
            return (
              sid === targetStuId ||
              (uid && uid === targetStuId) ||
              (slug && slug === targetStuId)
            );
          });
          const cell = matchedRow?.cells?.[colKey];
          if (cell && typeof cell === "object") {
            const maxScore =
              typeof cell.maxScore === "number" && Number.isFinite(cell.maxScore) && cell.maxScore > 0
                ? cell.maxScore
                : 100;
            if (typeof cell.quizScore === "number" && Number.isFinite(cell.quizScore) && cell.quizScore >= 0) {
              subLt = round2(Math.max(0, Math.min(5, (cell.quizScore / maxScore) * 5)));
            }
            const statusUp = String(cell.status || "").trim().toUpperCase();
            if (
              statusUp === "GRADED" &&
              typeof cell.score === "number" &&
              Number.isFinite(cell.score) &&
              cell.score >= 0
            ) {
              subTh = round2(Math.max(0, Math.min(5, (cell.score / maxScore) * 5)));
            }
            const hasAtts =
              (Array.isArray(cell.attachments) && cell.attachments.length > 0) ||
              Boolean(String(cell.submittedAt || "").trim());
            waitingSub =
              subTh === null &&
              (statusUp === "SUBMITTED_UNGRADED" || statusUp === "REDO_REQUESTED") &&
              hasAtts;
          }
        }
      }
    } catch {}
  }

  let theoryScore: number | null = null;
  if (slotLt !== null && slotLt > 0) theoryScore = slotLt;
  else if (subLt !== null && subLt > 0) theoryScore = subLt;
  else if (slotLt === 0) theoryScore = 0;
  else if (subLt === 0) theoryScore = 0;

  let practiceScore: number | null = null;
  if (slotTh !== null && slotTh > 0) practiceScore = slotTh;
  else if (subTh !== null && subTh > 0) practiceScore = subTh;
  else if (waitingSub) practiceScore = null;
  else if (slotTh === 0) practiceScore = 0;
  else if (subTh === 0) practiceScore = 0;

  return { theoryScore, practiceScore };
}


export function buildEnrichedSession14EvalList(classId: string) {
  const normalizedClassId = String(classId || "").trim().toUpperCase();
  const students = studentRepo
    .findByClass(normalizedClassId, false)
    .filter((stu) => Number(stu.isActive ?? 1) !== 0);

  const baseItems = students.map((stu) => {
    const rec = session14EvalRepo.getOrInit(normalizedClassId, stu.studentId);
    let quickTags: string[] = [];
    try {
      quickTags = JSON.parse(rec.quickTagsJson || "[]");
    } catch {
      quickTags = [];
    }
    let competencySource: Record<string, unknown> | null = null;
    if (rec.competencySourceJson && rec.competencySourceJson !== "{}") {
      try {
        const parsedSrc = JSON.parse(rec.competencySourceJson);
        if (parsedSrc && typeof parsedSrc === "object" && !Array.isArray(parsedSrc)) {
          competencySource = parsedSrc as Record<string, unknown>;
        }
      } catch {
        competencySource = null;
      }
    }

    const s14Work = spckSessionRepo.findOne(normalizedClassId, stu.studentId, 14);
    const sharedWork = spckUploadRepo.findOne(normalizedClassId, stu.studentId);
    const rawTitleCandidate =
      s14Work?.projectTitle || sharedWork?.baseProjectTitle || sharedWork?.projectTitle || "";
    const projectTitle = !isDefaultSpckProductTitle(rawTitleCandidate, stu.fullName)
      ? stripSpckSessionSuffix(rawTitleCandidate)
      : "";

    const rawDemoScore =
      typeof rec.demoRawTotalScore === "number" &&
      Number.isFinite(rec.demoRawTotalScore) &&
      rec.demoRawTotalScore > 0
        ? Math.round(rec.demoRawTotalScore * 1000) / 1000
        : rec.demoTotalScore;

    return {
      ...rec,
      fullName: stu.fullName,
      competencyScores: parseSession14CompetencyScores(rec.competencyJson),
      competencySource,
      demoScores: parseSession14DemoScores(rec.demoScoresJson, normalizedClassId),
      demoRawTotalScore: rawDemoScore,
      projectTitle,
      awardRanking: rec.awardRanking || "",
      awardRankGrade:
        rec.awardRankGrade !== undefined && rec.awardRankGrade !== null
          ? Number(rec.awardRankGrade)
          : null,
      quickTags,
    };
  });

  const isRob = isRoboticsClassCode(normalizedClassId);
  const s14SessionIds = classSessionRepo
    .findByClass(normalizedClassId)
    .filter((cs) => Number(cs.sessionNumber) === 14)
    .map((cs) => cs.sessionId);
  const absentStudentIdsS14 = new Set<string>();
  if (s14SessionIds.length > 0) {
    try {
      const placeholders = s14SessionIds.map(() => "?").join(",");
      const fbRows = getDb()
        .prepare(
          `SELECT studentId, attendanceStatus FROM session_feedbacks WHERE classId = ? AND sessionId IN (${placeholders})`
        )
        .all(normalizedClassId, ...s14SessionIds) as Array<{
        studentId: string;
        attendanceStatus?: string | null;
      }>;
      for (const r of fbRows) {
        if (/ABSENT|OFF|VANG/i.test(String(r.attendanceStatus || "").trim())) {
          absentStudentIdsS14.add(r.studentId);
        }
      }
    } catch {}
  }

  const rankItems = computeSession14AwardRankingsPure(
    baseItems.map((it) => ({
      studentId: it.studentId,
      fullName: it.fullName,
      rawTotalScore3dp: it.demoRawTotalScore,
      demoTotalScore: it.demoTotalScore,
      projectTitle: it.projectTitle,
    }))
  );
  const rankMap = new Map(rankItems.map((r) => [r.studentId, r]));

  return baseItems.map((item) => {
    const rankInfo = rankMap.get(item.studentId);
    const isAbsent = absentStudentIdsS14.has(item.studentId);
    const effectiveAwardRankGrade = isRob
      ? resolveRoboticsAwardRankGrade({
          manualGrade: item.awardRankGrade,
          isAbsent,
          awardRank: rankInfo?.awardRank ?? null,
          demoTotalScore: item.demoTotalScore,
          awardRankingText: item.awardRanking || rankInfo?.awardLabel || "",
        })
      : undefined;
    return {
      ...item,
      isAbsent,
      effectiveAwardRankGrade,
      rawScoreText: rankInfo?.rawScoreText || formatRawDemoScore3dp(item.demoRawTotalScore),
      awardRank: rankInfo?.awardRank ?? null,
      awardTier: rankInfo?.awardTier || "UNSCORED",
      isTiedAward: Boolean(rankInfo?.isTiedAward),
      awardLabel: rankInfo?.awardLabel || "",
      awardBadge: rankInfo?.awardBadge || "",
    };
  });
}

// ==========================================
// ADMIN CENTER CAMPUS REPOSITORY (v3.5.0)
// ==========================================

export type AdminBtvnSyncStatus =
  | "IDLE"
  | "SYNCING"
  | "VERIFIED"
  | "OUT_OF_SYNC"
  | "NEEDS_ATTENTION"
  | "FAILED";

export type AdminSpckTasksSyncStatus =
  | "IDLE"
  | "SYNCING"
  | "VERIFIED"
  | "MISSING"
  | "INCOMPLETE"
  | "FAILED";

export interface AdminCenterClassRecord {
  classCode: string;
  centerCode: string;
  lmsClassId: string;
  courseName: string;
  blockType: "CODING" | "ROBOTICS";
  isMakeupClass: number;
  status: string;
  startDate: string;
  endDate: string;
  currentSessionNumber: number;
  currentSessionDate: string;
  timeSlot: string;
  mainTeacher: string;
  assistantTeacher: string;
  specialEvent: string;
  activeStudentCount: number;
  teachingStudentCount: number;
  weeklyOpsJson: string;
  btvnSummaryJson: string;
  spckAuditJson: string;
  spckTasksJson: string;
  earlyWarningsJson: string;
  lmsReportCardSnapshotJson: string;
  btvnSyncStatus: AdminBtvnSyncStatus;
  btvnSyncedAt: string | null;
  btvnLastError: string | null;
  spckTasksSyncStatus: AdminSpckTasksSyncStatus;
  spckTasksSyncedAt: string | null;
  spckTasksLastError: string | null;
  lastScannedAt: string | null;
  lastError: string | null;
  updatedAt?: string;
}

export interface AdminCenterScanRunRecord {
  runId: string;
  centerCode: string;
  scanScope: "ALL" | "CODING_ONLY" | "SINGLE_CLASS" | "TEACHING_ONLY";
  status: "RUNNING" | "COMPLETED" | "PARTIAL" | "STOPPED" | "FAILED";
  totalClasses: number;
  scannedClasses: number;
  failedClassesJson: string;
  summaryJson: string;
  startedAt?: string;
  finishedAt?: string | null;
}

export interface AdminTeacherDirectoryRecord {
  centerCode: string;
  lmsTeacherId: string;
  fullName: string;
  fullNameNormalizedTones: string;
  username: string;
  workEmail: string;
  isActive: number;
  directoryRunId: string;
  syncedAt: string;
}

export interface AdminTeacherDirectoryUpsertInput {
  lmsTeacherId?: string;
  id?: string;
  fullName: string;
  fullNameNormalizedTones?: string;
  username?: string;
  workEmail?: string;
  isActive?: boolean | number;
  syncedAt?: string;
}

export interface AdminReplaceTeacherDirectoryResult {
  replacedCount: number;
  invalidatedLinksCount: number;
  invalidatedExactNames: string[];
}

export type AdminTeacherIdentityLinkStatus = "ACTIVE" | "INVALIDATED";

export interface AdminTeacherIdentityLinkRecord {
  id?: number;
  centerCode: string;
  exactNameTones: string;
  lmsTeacherId: string;
  confirmedBy: string;
  status: AdminTeacherIdentityLinkStatus;
  invalidatedReason: string | null;
  confirmedAt: string;
  updatedAt: string;
}

export interface AdminCenterScanSnapshotRecord {
  snapshotId: string;
  runId: string;
  centerCode: string;
  scanScope: string;
  scanIncludeMakeup: number;
  ruleVersion: string;
  sourceCompletenessJson: string;
  kpisJson: string;
  itemsJson: string;
  classesJson: string;
  bcnbVerifiedAt: string | null;
  createdAt: string;
}

export interface AdminSaveScanSnapshotWithRunCompletionParams {
  snapshotId?: string;
  runId: string;
  centerCode: string;
  scanScope: AdminCenterScanRunRecord["scanScope"];
  scanIncludeMakeup: boolean | number;
  ruleVersion: string;
  totalClasses: number;
  scannedClasses: number;
  failedClassesJson?: string;
  summaryJson?: string;
  finishedAt?: string;
  sourceCompletenessJson: string;
  kpisJson: string;
  itemsJson: string;
  classesJson: string;
  bcnbVerifiedAt?: string | null;
  createdAt?: string;
  /**
   * Optional active classCode keep-list pruned atomically inside the same BEGIN IMMEDIATE
   * transaction as scan-run COMPLETED update and immutable snapshot insertion.
   * Only runs when provided with >= 1 non-empty classCode (never pass during background auto-sync).
   */
  pruneCenterClassesKeepList?: string[];
}

const ADMIN_DIRECTORY_WORK_EMAIL_REGEX =
  /^[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}$/;

function sanitizeDirectoryWorkEmail(raw: unknown): string {
  const clean = String(raw || "").trim().toLowerCase();
  if (!clean || clean.length > 254 || /[\r\n\s]/.test(clean)) return "";
  return ADMIN_DIRECTORY_WORK_EMAIL_REGEX.test(clean) ? clean : "";
}

export interface AdminScanLockRecord {
  lockKey: string;
  centerCode: string;
  ownerId: string;
  ownerPid: number;
  mode: string;
  fencingToken: number;
  acquiredAt: string;
  leaseExpiresAt: string;
  heartbeatAt: string;
  releasedAt: string | null;
}

export interface AdminScanLockHeldBy {
  ownerId: string;
  ownerPid: number;
  mode: string;
  leaseExpiresAt: string;
  fencingToken: number;
}

export interface AdminAcquireScanLockParams {
  centerCode: string;
  ownerId: string;
  ownerPid: number;
  mode: string;
  leaseMs?: number;
  lockKey?: string;
  nowIso?: string;
}

export type AdminAcquireScanLockResult =
  | {
      acquired: true;
      lockKey: string;
      ownerId: string;
      fencingToken: number;
      leaseExpiresAt: string;
    }
  | {
      acquired: false;
      lockKey: string;
      heldBy: AdminScanLockHeldBy;
    };

export interface AdminRenewScanLockParams {
  lockKey: string;
  ownerId: string;
  fencingToken: number;
  leaseMs?: number;
  nowIso?: string;
}

export interface AdminRenewScanLockResult {
  renewed: boolean;
  lockKey: string;
  ownerId: string;
  fencingToken: number;
  leaseExpiresAt: string | null;
  reason?: string;
}

export interface AdminScanLockOwnerCheckParams {
  lockKey: string;
  ownerId: string;
  fencingToken: number;
  nowIso?: string;
}

export interface AdminAutoSyncRunRecord {
  id: number;
  centerCode: string;
  slotKey: string;
  status: string;
  reason: string;
  runId: string | null;
  includeMakeupClasses: number;
  createdAt: string;
  updatedAt: string;
}

export interface AdminTryClaimAutoSyncSlotParams {
  centerCode: string;
  slotKey: string;
  includeMakeupClasses: boolean | number;
  status?: string;
  reason?: string;
  nowIso?: string;
}

export type AdminTryClaimAutoSyncSlotResult =
  | {
      claimed: true;
      record: AdminAutoSyncRunRecord;
    }
  | {
      claimed: false;
      existing?: AdminAutoSyncRunRecord;
    };

export interface AdminUpdateAutoSyncSlotResultParams {
  centerCode: string;
  slotKey: string;
  status: string;
  reason: string;
  runId?: string | null;
  nowIso?: string;
}

export interface AdminEmailPreviewTokenRecord {
  tokenSha256: string;
  kind: string;
  centerCode: string;
  snapshotId: string;
  mode: string;
  previewDigest: string;
  payloadJson: string;
  expiresAt: string;
  consumedAt: string | null;
  createdAt: string;
}

export interface AdminCreateEmailPreviewTokenParams {
  tokenSha256: string;
  kind: string;
  centerCode: string;
  snapshotId: string;
  mode?: string;
  previewDigest: string;
  payloadJson: string;
  expiresAt: string;
  nowIso?: string;
}

export type AdminConsumeEmailPreviewTokenResult =
  | {
      ok: true;
      record: AdminEmailPreviewTokenRecord;
    }
  | {
      ok: false;
      code:
        | "PREVIEW_TOKEN_INVALID"
        | "PREVIEW_TOKEN_NOT_FOUND"
        | "PREVIEW_TOKEN_ALREADY_CONSUMED"
        | "PREVIEW_TOKEN_EXPIRED"
        | "PREVIEW_DIGEST_MISMATCH";
      error: string;
      record?: AdminEmailPreviewTokenRecord;
    };

export interface AdminEmailAuditLogRecord {
  id: number;
  auditUuid: string;
  kind: string;
  batchUuid: string | null;
  centerCode: string;
  snapshotId: string;
  targetKey: string;
  recipientSha256: string;
  previewTokenSha256: string | null;
  previewDigest: string;
  contentSha256: string;
  csvSha256: string | null;
  mode: string;
  deliveryStatus: string;
  acceptedCount: number;
  rejectedCount: number;
  issueCount: number;
  errorMessage: string | null;
  reconciledAt: string | null;
  reconciledBy: string | null;
  reconcileNote: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface AdminReserveEmailSendIntentParams {
  auditUuid?: string;
  kind: string;
  batchUuid?: string | null;
  centerCode: string;
  snapshotId: string;
  targetKey: string;
  recipientSha256: string;
  previewTokenSha256?: string | null;
  previewDigest: string;
  contentSha256: string;
  csvSha256?: string | null;
  mode?: string;
  issueCount?: number;
  duplicateWindowSeconds?: number;
  duplicateMatchKinds?: string[];
  confirmDuplicate?: boolean;
  nowIso?: string;
}

export type AdminReserveEmailSendIntentResult =
  | {
      ok: true;
      auditUuid: string;
      record: AdminEmailAuditLogRecord;
    }
  | {
      ok: false;
      code: "UNRESOLVED_EMAIL_PENDING_RECONCILE";
      existingAuditUuid: string;
      existingDeliveryStatus: string;
      error: string;
    }
  | {
      ok: false;
      code: "DUPLICATE_EMAIL_WINDOW_300S";
      existingAuditUuid: string;
      secondsAgo: number;
      error: string;
    };

export interface AdminFinalizeEmailSendAuditParams {
  auditUuid: string;
  deliveryStatus: string;
  acceptedCount?: number;
  rejectedCount?: number;
  errorMessage?: string | null;
  nowIso?: string;
}

export interface AdminReconcileEmailAuditParams {
  auditUuid: string;
  resolvedStatus: string;
  reconciledBy: string;
  reconcileNote: string;
  acceptedCount?: number;
  rejectedCount?: number;
  nowIso?: string;
}

const SHA256_HEX_REGEX = /^[a-f0-9]{64}$/i;
const SQLITE_LOCALTIME_REGEX =
  /^(\d{4})-(\d{2})-(\d{2}) (\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,3}))?$/;

const DEFAULT_ADMIN_SCAN_LOCK_LEASE_MS = 120_000;
const DEFAULT_EMAIL_DUPLICATE_WINDOW_SECONDS = 300;
const DEFAULT_TEACHER_REMINDER_WINDOW_SECONDS = 86_400;

const FINALIZABLE_EMAIL_DELIVERY_STATUSES = new Set([
  "DRY_RUN",
  "SENT_SMTP",
  "PARTIAL",
  "REJECTED",
  "FAILED_BEFORE_SEND",
  "UNKNOWN",
  "RECONCILED_CONFIRMED_SENT",
  "RECONCILED_CONFIRMED_NOT_SENT",
]);

const RECONCILABLE_TARGET_STATUSES = new Set([
  "SENT_SMTP",
  "PARTIAL",
  "REJECTED",
  "FAILED_BEFORE_SEND",
  "RECONCILED_CONFIRMED_SENT",
  "RECONCILED_CONFIRMED_NOT_SENT",
]);

function normalizeRequiredSha256Hex(raw: unknown, fieldName: string): string {
  const clean = String(raw || "").trim().toLowerCase();
  if (!SHA256_HEX_REGEX.test(clean)) {
    throw new Error(
      `[adminCenterRepo] ${fieldName} phải là chuỗi SHA-256 hex 64 ký tự (tuyệt đối không lưu email/token gốc).`
    );
  }
  return clean;
}

function parseDbTimestampMs(raw: unknown): number {
  const str = String(raw || "").trim();
  if (!str) return Number.NaN;
  const localMatch = str.match(SQLITE_LOCALTIME_REGEX);
  if (localMatch) {
    const year = Number(localMatch[1]);
    const month = Number(localMatch[2]);
    const day = Number(localMatch[3]);
    const hour = Number(localMatch[4]);
    const minute = Number(localMatch[5]);
    const second = Number(localMatch[6]);
    const ms = localMatch[7] ? Number(localMatch[7].padEnd(3, "0")) : 0;
    return new Date(year, month - 1, day, hour, minute, second, ms).getTime();
  }
  return Date.parse(str);
}

function resolveAdminNowTimestamp(explicitNowIso?: string): {
  nowMs: number;
  nowIso: string;
} {
  const clean = String(explicitNowIso || "").trim();
  if (clean) {
    const parsedMs = parseDbTimestampMs(clean);
    if (!Number.isFinite(parsedMs)) {
      throw new Error(`[adminCenterRepo] Thời điểm nowIso không hợp lệ: "${clean}".`);
    }
    return { nowMs: parsedMs, nowIso: new Date(parsedMs).toISOString() };
  }
  const nowMs = Date.now();
  return { nowMs, nowIso: new Date(nowMs).toISOString() };
}

function buildAdminScanLockKey(centerCode: string, explicitLockKey?: string): string {
  const clean = String(explicitLockKey || "").trim();
  if (clean) return clean;
  return `admin_scan:${centerCode}`;
}

function sanitizeEmailAuditLogText(raw: unknown, maxLen: number): string {
  const text = String(raw ?? "");
  if (!text) return "";
  return redactEmailAddresses(redactSecrets(text)).trim().slice(0, maxLen);
}

export const adminCenterRepo = {
  upsertClass(
    record: Omit<AdminCenterClassRecord, "updatedAt"> & { updatedAt?: string }
  ): AdminCenterClassRecord {
    const db = getDb();
    const classCode = String(record.classCode || "").trim().toUpperCase();
    const centerCode = String(record.centerCode || "205ALHP").trim().toUpperCase();
    if (!classCode) {
      throw new Error("[adminCenterRepo.upsertClass] Thiếu classCode.");
    }

    db.prepare(`
      INSERT INTO admin_center_classes (
        classCode, centerCode, lmsClassId, courseName, blockType, isMakeupClass,
        status, startDate, endDate, currentSessionNumber, currentSessionDate,
        timeSlot, mainTeacher, assistantTeacher, specialEvent,
        activeStudentCount, teachingStudentCount,
        weeklyOpsJson, btvnSummaryJson, spckAuditJson, spckTasksJson,
        earlyWarningsJson, lmsReportCardSnapshotJson,
        btvnSyncStatus, btvnSyncedAt, btvnLastError,
        spckTasksSyncStatus, spckTasksSyncedAt, spckTasksLastError,
        lastScannedAt, lastError, updatedAt
      )
      VALUES (
        @classCode, @centerCode, @lmsClassId, @courseName, @blockType, @isMakeupClass,
        @status, @startDate, @endDate, @currentSessionNumber, @currentSessionDate,
        @timeSlot, @mainTeacher, @assistantTeacher, @specialEvent,
        @activeStudentCount, @teachingStudentCount,
        @weeklyOpsJson, @btvnSummaryJson, @spckAuditJson, @spckTasksJson,
        @earlyWarningsJson, @lmsReportCardSnapshotJson,
        @btvnSyncStatus, @btvnSyncedAt, @btvnLastError,
        @spckTasksSyncStatus, @spckTasksSyncedAt, @spckTasksLastError,
        @lastScannedAt, @lastError, datetime('now', 'localtime')
      )
      ON CONFLICT(classCode) DO UPDATE SET
        centerCode = excluded.centerCode,
        lmsClassId = excluded.lmsClassId,
        courseName = excluded.courseName,
        blockType = excluded.blockType,
        isMakeupClass = excluded.isMakeupClass,
        status = excluded.status,
        startDate = excluded.startDate,
        endDate = excluded.endDate,
        currentSessionNumber = excluded.currentSessionNumber,
        currentSessionDate = excluded.currentSessionDate,
        timeSlot = excluded.timeSlot,
        mainTeacher = excluded.mainTeacher,
        assistantTeacher = excluded.assistantTeacher,
        specialEvent = excluded.specialEvent,
        activeStudentCount = excluded.activeStudentCount,
        teachingStudentCount = excluded.teachingStudentCount,
        weeklyOpsJson = excluded.weeklyOpsJson,
        btvnSummaryJson = excluded.btvnSummaryJson,
        spckAuditJson = excluded.spckAuditJson,
        spckTasksJson = excluded.spckTasksJson,
        earlyWarningsJson = excluded.earlyWarningsJson,
        lmsReportCardSnapshotJson = CASE
          WHEN excluded.lmsReportCardSnapshotJson = '{}' AND admin_center_classes.lmsReportCardSnapshotJson != '{}'
            THEN admin_center_classes.lmsReportCardSnapshotJson
          ELSE excluded.lmsReportCardSnapshotJson
        END,
        btvnSyncStatus = excluded.btvnSyncStatus,
        btvnSyncedAt = COALESCE(excluded.btvnSyncedAt, admin_center_classes.btvnSyncedAt),
        btvnLastError = excluded.btvnLastError,
        spckTasksSyncStatus = excluded.spckTasksSyncStatus,
        spckTasksSyncedAt = COALESCE(excluded.spckTasksSyncedAt, admin_center_classes.spckTasksSyncedAt),
        spckTasksLastError = excluded.spckTasksLastError,
        lastScannedAt = excluded.lastScannedAt,
        lastError = excluded.lastError,
        updatedAt = datetime('now', 'localtime')
    `).run({
      classCode,
      centerCode,
      lmsClassId: String(record.lmsClassId || ""),
      courseName: String(record.courseName || ""),
      blockType: record.blockType === "ROBOTICS" ? "ROBOTICS" : "CODING",
      isMakeupClass: record.isMakeupClass ? 1 : 0,
      status: String(record.status || "Running"),
      startDate: String(record.startDate || ""),
      endDate: String(record.endDate || ""),
      currentSessionNumber: Number(record.currentSessionNumber || 0),
      currentSessionDate: String(record.currentSessionDate || ""),
      timeSlot: String(record.timeSlot || ""),
      mainTeacher: String(record.mainTeacher || ""),
      assistantTeacher: String(record.assistantTeacher || ""),
      specialEvent: String(record.specialEvent || ""),
      activeStudentCount: Number(record.activeStudentCount || 0),
      teachingStudentCount: Number(record.teachingStudentCount || 0),
      weeklyOpsJson: String(record.weeklyOpsJson || "{}"),
      btvnSummaryJson: String(record.btvnSummaryJson || "{}"),
      spckAuditJson: String(record.spckAuditJson || "{}"),
      spckTasksJson: String(record.spckTasksJson || "{}"),
      earlyWarningsJson: String(record.earlyWarningsJson || "[]"),
      lmsReportCardSnapshotJson: String(record.lmsReportCardSnapshotJson || "{}"),
      btvnSyncStatus: record.btvnSyncStatus || "IDLE",
      btvnSyncedAt: record.btvnSyncedAt ?? null,
      btvnLastError: record.btvnLastError ?? null,
      spckTasksSyncStatus: record.spckTasksSyncStatus || "IDLE",
      spckTasksSyncedAt: record.spckTasksSyncedAt ?? null,
      spckTasksLastError: record.spckTasksLastError ?? null,
      lastScannedAt: record.lastScannedAt ?? null,
      lastError: record.lastError ?? null,
    });

    return this.findClass(classCode)!;
  },

  findClass(rawClassCode: string): AdminCenterClassRecord | undefined {
    const db = getDb();
    const classCode = String(rawClassCode || "").trim().toUpperCase();
    if (!classCode) return undefined;
    return db
      .prepare(`SELECT * FROM admin_center_classes WHERE classCode = ?`)
      .get(classCode) as AdminCenterClassRecord | undefined;
  },

  listClasses(filter?: {
    centerCode?: string;
    includeMakeup?: boolean;
  }): AdminCenterClassRecord[] {
    const db = getDb();
    const conditions: string[] = [];
    const params: unknown[] = [];

    if (filter?.centerCode) {
      conditions.push(`centerCode = ?`);
      params.push(String(filter.centerCode).trim().toUpperCase());
    }
    if (filter?.includeMakeup === false) {
      conditions.push(`isMakeupClass = 0`);
    }

    const whereClause =
      conditions.length > 0 ? `WHERE ${conditions.join(" AND ")}` : "";
    return db
      .prepare(
        `SELECT * FROM admin_center_classes ${whereClause} ORDER BY blockType ASC, currentSessionNumber DESC, classCode ASC`
      )
      .all(...params) as AdminCenterClassRecord[];
  },

  updateBtvnSyncState(
    rawClassCode: string,
    patch: {
      btvnSyncStatus: AdminBtvnSyncStatus;
      btvnSyncedAt?: string | null;
      btvnLastError?: string | null;
      btvnSummaryJson?: string;
      lmsReportCardSnapshotJson?: string;
    }
  ): AdminCenterClassRecord | undefined {
    const db = getDb();
    const classCode = String(rawClassCode || "").trim().toUpperCase();
    const existing = this.findClass(classCode);
    if (!existing) return undefined;

    db.prepare(`
      UPDATE admin_center_classes
      SET btvnSyncStatus = ?,
          btvnSyncedAt = ?,
          btvnLastError = ?,
          btvnSummaryJson = COALESCE(?, btvnSummaryJson),
          lmsReportCardSnapshotJson = COALESCE(?, lmsReportCardSnapshotJson),
          updatedAt = datetime('now', 'localtime')
      WHERE classCode = ?
    `).run(
      patch.btvnSyncStatus,
      patch.btvnSyncedAt !== undefined ? patch.btvnSyncedAt : existing.btvnSyncedAt,
      patch.btvnLastError !== undefined ? patch.btvnLastError : null,
      patch.btvnSummaryJson ?? null,
      patch.lmsReportCardSnapshotJson ?? null,
      classCode
    );
    return this.findClass(classCode);
  },

  updateSpckTasksSyncState(
    rawClassCode: string,
    patch: {
      spckTasksSyncStatus: AdminSpckTasksSyncStatus;
      spckTasksSyncedAt?: string | null;
      spckTasksLastError?: string | null;
      spckTasksJson?: string;
    }
  ): AdminCenterClassRecord | undefined {
    const db = getDb();
    const classCode = String(rawClassCode || "").trim().toUpperCase();
    const existing = this.findClass(classCode);
    if (!existing) return undefined;

    db.prepare(`
      UPDATE admin_center_classes
      SET spckTasksSyncStatus = ?,
          spckTasksSyncedAt = ?,
          spckTasksLastError = ?,
          spckTasksJson = COALESCE(?, spckTasksJson),
          updatedAt = datetime('now', 'localtime')
      WHERE classCode = ?
    `).run(
      patch.spckTasksSyncStatus,
      patch.spckTasksSyncedAt !== undefined
        ? patch.spckTasksSyncedAt
        : existing.spckTasksSyncedAt,
      patch.spckTasksLastError !== undefined ? patch.spckTasksLastError : null,
      patch.spckTasksJson ?? null,
      classCode
    );
    return this.findClass(classCode);
  },

  clearCenterClassesNotIn(rawCenterCode: string, activeClassCodes: string[]): number {
    const db = getDb();
    const centerCode = String(rawCenterCode || "").trim().toUpperCase();
    const normalized = Array.from(
      new Set(
        activeClassCodes
          .map((c) => String(c || "").trim().toUpperCase())
          .filter(Boolean)
      )
    );
    if (!centerCode || normalized.length === 0) return 0;
    const placeholders = normalized.map(() => "?").join(", ");
    const res = db
      .prepare(
        `DELETE FROM admin_center_classes WHERE centerCode = ? AND classCode NOT IN (${placeholders})`
      )
      .run(centerCode, ...normalized);
    return res.changes;
  },

  createScanRun(record: AdminCenterScanRunRecord): AdminCenterScanRunRecord {
    const db = getDb();
    db.prepare(`
      INSERT INTO admin_center_scan_runs (
        runId, centerCode, scanScope, status, totalClasses, scannedClasses,
        failedClassesJson, summaryJson, startedAt, finishedAt
      )
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, datetime('now', 'localtime'), ?)
    `).run(
      record.runId,
      record.centerCode.trim().toUpperCase(),
      record.scanScope,
      record.status,
      Number(record.totalClasses || 0),
      Number(record.scannedClasses || 0),
      record.failedClassesJson || "[]",
      record.summaryJson || "{}",
      record.finishedAt ?? null
    );
    return db
      .prepare(`SELECT * FROM admin_center_scan_runs WHERE runId = ?`)
      .get(record.runId) as AdminCenterScanRunRecord;
  },

  updateScanRun(
    runId: string,
    patch: Partial<
      Pick<
        AdminCenterScanRunRecord,
        "status" | "totalClasses" | "scannedClasses" | "failedClassesJson" | "summaryJson" | "finishedAt"
      >
    >
  ): void {
    const db = getDb();
    const current = db
      .prepare(`SELECT * FROM admin_center_scan_runs WHERE runId = ?`)
      .get(runId) as AdminCenterScanRunRecord | undefined;
    if (!current) return;
    db.prepare(`
      UPDATE admin_center_scan_runs
      SET status = ?,
          totalClasses = ?,
          scannedClasses = ?,
          failedClassesJson = ?,
          summaryJson = ?,
          finishedAt = ?
      WHERE runId = ?
    `).run(
      patch.status ?? current.status,
      patch.totalClasses ?? current.totalClasses,
      patch.scannedClasses ?? current.scannedClasses,
      patch.failedClassesJson ?? current.failedClassesJson,
      patch.summaryJson ?? current.summaryJson,
      patch.finishedAt !== undefined ? patch.finishedAt : current.finishedAt ?? null,
      runId
    );
  },

  getLatestScanRun(rawCenterCode: string): AdminCenterScanRunRecord | undefined {
    const db = getDb();
    const centerCode = String(rawCenterCode || "").trim().toUpperCase();
    return db
      .prepare(
        `SELECT * FROM admin_center_scan_runs WHERE centerCode = ? ORDER BY rowid DESC LIMIT 1`
      )
      .get(centerCode) as AdminCenterScanRunRecord | undefined;
  },

  replaceTeacherDirectory(
    rawCenterCode: string,
    directoryRunId: string,
    entries: AdminTeacherDirectoryUpsertInput[],
    options?: { directoryComplete?: boolean; syncedAt?: string }
  ): AdminReplaceTeacherDirectoryResult {
    const db = getDb();
    const centerCode = String(rawCenterCode || "").trim().toUpperCase();
    if (!centerCode) {
      throw new Error("[adminCenterRepo.replaceTeacherDirectory] Thiếu centerCode.");
    }
    if (!Array.isArray(entries)) {
      throw new Error("[adminCenterRepo.replaceTeacherDirectory] Danh sách entries không hợp lệ.");
    }
    if (options?.directoryComplete === false) {
      throw new Error(
        "[adminCenterRepo.replaceTeacherDirectory] Từ chối ghi đè danh bạ giáo viên khi directoryComplete=false."
      );
    }
    if (entries.length === 0) {
      throw new Error(
        "[adminCenterRepo.replaceTeacherDirectory] Danh sách giáo viên rỗng (0 bản ghi) — từ chối xóa trắng danh bạ đã lưu."
      );
    }

    const cleanRunId = String(directoryRunId || "").trim();
    const nowIso = String(options?.syncedAt || "").trim() || new Date().toISOString();

    return runImmediateTransaction(db, () => {
      const dedupedByTeacherId = new Map<string, AdminTeacherDirectoryRecord>();
      for (const raw of entries) {
        if (!raw || typeof raw !== "object") continue;
        const lmsTeacherId = String(raw.lmsTeacherId ?? raw.id ?? "").trim();
        if (!lmsTeacherId) continue;
        const fullName = String(raw.fullName ?? "").normalize("NFC").trim();
        const fullNameNormalizedTones = sharedNormViNamePreserveTones(
          raw.fullNameNormalizedTones || fullName
        );
        const username = String(raw.username ?? "").trim();
        const workEmail = sanitizeDirectoryWorkEmail(raw.workEmail);
        const isActive =
          raw.isActive === false || raw.isActive === 0 ? 0 : 1;
        const syncedAt = String(raw.syncedAt || "").trim() || nowIso;

        dedupedByTeacherId.set(lmsTeacherId, {
          centerCode,
          lmsTeacherId,
          fullName,
          fullNameNormalizedTones,
          username,
          workEmail,
          isActive,
          directoryRunId: cleanRunId,
          syncedAt,
        });
      }

      const normalizedRows = Array.from(dedupedByTeacherId.values());
      if (normalizedRows.length === 0) {
        throw new Error(
          "[adminCenterRepo.replaceTeacherDirectory] Không có bản ghi giáo viên hợp lệ nào (0 lmsTeacherId) — từ chối xóa trắng danh bạ đã lưu."
        );
      }

      db.prepare(`DELETE FROM admin_teacher_directory WHERE centerCode = ?`).run(
        centerCode
      );

      const insertStmt = db.prepare(`
        INSERT INTO admin_teacher_directory (
          centerCode, lmsTeacherId, fullName, fullNameNormalizedTones,
          username, workEmail, isActive, directoryRunId, syncedAt
        )
        VALUES (
          @centerCode, @lmsTeacherId, @fullName, @fullNameNormalizedTones,
          @username, @workEmail, @isActive, @directoryRunId, @syncedAt
        )
      `);

      const activeCountByNameTones = new Map<string, number>();
      for (const row of normalizedRows) {
        insertStmt.run(row);
        if (row.isActive === 1 && row.fullNameNormalizedTones) {
          activeCountByNameTones.set(
            row.fullNameNormalizedTones,
            (activeCountByNameTones.get(row.fullNameNormalizedTones) || 0) + 1
          );
        }
      }

      const activeLinks = db
        .prepare(
          `SELECT * FROM admin_teacher_identity_links WHERE centerCode = ? AND status = 'ACTIVE'`
        )
        .all(centerCode) as AdminTeacherIdentityLinkRecord[];

      const invalidateStmt = db.prepare(`
        UPDATE admin_teacher_identity_links
        SET status = 'INVALIDATED',
            invalidatedReason = ?,
            updatedAt = ?
        WHERE id = ?
      `);

      const invalidatedExactNames: string[] = [];
      for (const link of activeLinks) {
        const normalizedLinkName = sharedNormViNamePreserveTones(link.exactNameTones);
        const dirEntry = dedupedByTeacherId.get(String(link.lmsTeacherId || "").trim());

        let reason: string | null = null;
        if (!dirEntry) {
          reason = "TEACHER_MISSING_FROM_DIRECTORY";
        } else if (dirEntry.isActive !== 1) {
          reason = "TEACHER_INACTIVE";
        } else if (dirEntry.fullNameNormalizedTones !== normalizedLinkName) {
          reason = "TEACHER_NAME_CHANGED";
        } else if ((activeCountByNameTones.get(normalizedLinkName) || 0) >= 2) {
          reason = "DUPLICATE_ACTIVE_NAME_IN_DIRECTORY";
        }

        if (reason && link.id !== undefined) {
          invalidateStmt.run(reason, nowIso, link.id);
          invalidatedExactNames.push(link.exactNameTones);
        }
      }

      return {
        replacedCount: normalizedRows.length,
        invalidatedLinksCount: invalidatedExactNames.length,
        invalidatedExactNames,
      };
    });
  },

  listTeacherDirectory(rawCenterCode: string): AdminTeacherDirectoryRecord[] {
    const db = getDb();
    const centerCode = String(rawCenterCode || "").trim().toUpperCase();
    if (!centerCode) return [];
    return db
      .prepare(
        `SELECT * FROM admin_teacher_directory
         WHERE centerCode = ?
         ORDER BY isActive DESC, fullNameNormalizedTones ASC, lmsTeacherId ASC`
      )
      .all(centerCode) as AdminTeacherDirectoryRecord[];
  },

  listTeacherIdentityLinks(rawCenterCode: string): AdminTeacherIdentityLinkRecord[] {
    const db = getDb();
    const centerCode = String(rawCenterCode || "").trim().toUpperCase();
    if (!centerCode) return [];
    return db
      .prepare(
        `SELECT * FROM admin_teacher_identity_links
         WHERE centerCode = ?
         ORDER BY CASE WHEN status = 'ACTIVE' THEN 0 ELSE 1 END ASC, exactNameTones ASC, id ASC`
      )
      .all(centerCode) as AdminTeacherIdentityLinkRecord[];
  },

  confirmTeacherIdentityLink(
    rawCenterCode: string,
    rawExactNameTones: string,
    rawLmsTeacherId: string,
    confirmedBy: string = "local-admin"
  ): AdminTeacherIdentityLinkRecord {
    const db = getDb();
    const centerCode = String(rawCenterCode || "").trim().toUpperCase();
    const exactNameTones = sharedNormViNamePreserveTones(rawExactNameTones);
    const lmsTeacherId = String(rawLmsTeacherId || "").trim();
    const actor = String(confirmedBy || "local-admin").trim() || "local-admin";

    if (!centerCode) {
      throw new Error("[adminCenterRepo.confirmTeacherIdentityLink] Thiếu centerCode.");
    }
    if (!exactNameTones) {
      throw new Error("[adminCenterRepo.confirmTeacherIdentityLink] Thiếu exactNameTones.");
    }
    if (!lmsTeacherId) {
      throw new Error("[adminCenterRepo.confirmTeacherIdentityLink] Thiếu lmsTeacherId.");
    }

    return runImmediateTransaction(db, () => {
      const target = db
        .prepare(
          `SELECT * FROM admin_teacher_directory WHERE centerCode = ? AND lmsTeacherId = ?`
        )
        .get(centerCode, lmsTeacherId) as AdminTeacherDirectoryRecord | undefined;

      if (!target) {
        throw new Error(
          `[adminCenterRepo.confirmTeacherIdentityLink] Không tìm thấy giáo viên lmsTeacherId='${lmsTeacherId}' trong danh bạ cơ sở ${centerCode}.`
        );
      }
      if (target.isActive !== 1) {
        throw new Error(
          `[adminCenterRepo.confirmTeacherIdentityLink] Giáo viên lmsTeacherId='${lmsTeacherId}' đang ngừng hoạt động (isActive=0).`
        );
      }
      const targetNormName = sharedNormViNamePreserveTones(
        target.fullNameNormalizedTones || target.fullName
      );
      if (targetNormName !== exactNameTones) {
        throw new Error(
          `[adminCenterRepo.confirmTeacherIdentityLink] Họ tên có dấu trong danh bạ ('${target.fullName}') không khớp chính xác với '${exactNameTones}'.`
        );
      }

      const activeSameNameRow = db
        .prepare(
          `SELECT COUNT(*) AS cnt
           FROM admin_teacher_directory
           WHERE centerCode = ? AND fullNameNormalizedTones = ? AND isActive = 1`
        )
        .get(centerCode, exactNameTones) as { cnt: number } | undefined;
      const activeSameNameCount = Number(activeSameNameRow?.cnt || 0);
      if (activeSameNameCount !== 1) {
        throw new Error(
          `[adminCenterRepo.confirmTeacherIdentityLink] Có ${activeSameNameCount} giáo viên đang hoạt động trùng họ tên '${exactNameTones}' tại cơ sở ${centerCode} — yêu cầu duy nhất 1 giáo viên.`
        );
      }

      const nowIso = new Date().toISOString();
      db.prepare(`
        INSERT INTO admin_teacher_identity_links (
          centerCode, exactNameTones, lmsTeacherId, confirmedBy,
          status, invalidatedReason, confirmedAt, updatedAt
        )
        VALUES (?, ?, ?, ?, 'ACTIVE', NULL, ?, ?)
        ON CONFLICT(centerCode, exactNameTones) DO UPDATE SET
          lmsTeacherId = excluded.lmsTeacherId,
          confirmedBy = excluded.confirmedBy,
          status = 'ACTIVE',
          invalidatedReason = NULL,
          confirmedAt = excluded.confirmedAt,
          updatedAt = excluded.updatedAt
      `).run(centerCode, exactNameTones, lmsTeacherId, actor, nowIso, nowIso);

      return db
        .prepare(
          `SELECT * FROM admin_teacher_identity_links WHERE centerCode = ? AND exactNameTones = ?`
        )
        .get(centerCode, exactNameTones) as AdminTeacherIdentityLinkRecord;
    });
  },

  invalidateTeacherIdentityLink(
    rawCenterCode: string,
    rawExactNameTones: string,
    reason: string
  ): AdminTeacherIdentityLinkRecord | undefined {
    const db = getDb();
    const centerCode = String(rawCenterCode || "").trim().toUpperCase();
    const exactNameTones = sharedNormViNamePreserveTones(rawExactNameTones);
    const cleanReason = String(reason || "MANUAL_INVALIDATION").trim() || "MANUAL_INVALIDATION";
    if (!centerCode || !exactNameTones) return undefined;

    return runImmediateTransaction(db, () => {
      const existing = db
        .prepare(
          `SELECT * FROM admin_teacher_identity_links WHERE centerCode = ? AND exactNameTones = ?`
        )
        .get(centerCode, exactNameTones) as AdminTeacherIdentityLinkRecord | undefined;
      if (!existing) return undefined;

      const nowIso = new Date().toISOString();
      db.prepare(`
        UPDATE admin_teacher_identity_links
        SET status = 'INVALIDATED',
            invalidatedReason = ?,
            updatedAt = ?
        WHERE centerCode = ? AND exactNameTones = ?
      `).run(cleanReason, nowIso, centerCode, exactNameTones);

      return db
        .prepare(
          `SELECT * FROM admin_teacher_identity_links WHERE centerCode = ? AND exactNameTones = ?`
        )
        .get(centerCode, exactNameTones) as AdminTeacherIdentityLinkRecord;
    });
  },

  saveScanSnapshotWithRunCompletion(
    params: AdminSaveScanSnapshotWithRunCompletionParams
  ): AdminCenterScanSnapshotRecord {
    const db = getDb();
    const runId = String(params.runId || "").trim();
    const centerCode = String(params.centerCode || "").trim().toUpperCase();
    const scanScope = params.scanScope;
    const ruleVersion = String(params.ruleVersion || "").trim();
    const snapshotId =
      String(params.snapshotId || "").trim() || `snap_${crypto.randomUUID()}`;

    if (!runId) {
      throw new Error("[adminCenterRepo.saveScanSnapshotWithRunCompletion] Thiếu runId.");
    }
    if (!centerCode) {
      throw new Error("[adminCenterRepo.saveScanSnapshotWithRunCompletion] Thiếu centerCode.");
    }
    if (!scanScope) {
      throw new Error("[adminCenterRepo.saveScanSnapshotWithRunCompletion] Thiếu scanScope.");
    }
    if (!ruleVersion) {
      throw new Error("[adminCenterRepo.saveScanSnapshotWithRunCompletion] Thiếu ruleVersion.");
    }

    const scanIncludeMakeup = params.scanIncludeMakeup ? 1 : 0;
    const totalClasses = Math.max(0, Math.floor(Number(params.totalClasses || 0)));
    const scannedClasses = Math.max(0, Math.floor(Number(params.scannedClasses || 0)));
    const finishedAt = String(params.finishedAt || "").trim() || new Date().toISOString();
    const explicitCreatedAt = String(params.createdAt || "").trim() || null;

    return runImmediateTransaction(db, () => {
      const existingRun = db
        .prepare(`SELECT * FROM admin_center_scan_runs WHERE runId = ?`)
        .get(runId) as AdminCenterScanRunRecord | undefined;

      if (!existingRun) {
        throw new Error(
          `[adminCenterRepo.saveScanSnapshotWithRunCompletion] Không tìm thấy phiên quét runId='${runId}' trong admin_center_scan_runs.`
        );
      }
      if (String(existingRun.centerCode || "").trim().toUpperCase() !== centerCode) {
        throw new Error(
          `[adminCenterRepo.saveScanSnapshotWithRunCompletion] centerCode không khớp (run='${existingRun.centerCode}', snapshot='${centerCode}').`
        );
      }

      db.prepare(`
        UPDATE admin_center_scan_runs
        SET status = 'COMPLETED',
            totalClasses = ?,
            scannedClasses = ?,
            failedClassesJson = ?,
            summaryJson = ?,
            finishedAt = ?
        WHERE runId = ?
      `).run(
        totalClasses,
        scannedClasses,
        params.failedClassesJson !== undefined
          ? String(params.failedClassesJson || "[]")
          : existingRun.failedClassesJson,
        params.summaryJson !== undefined
          ? String(params.summaryJson || "{}")
          : existingRun.summaryJson,
        finishedAt,
        runId
      );

      db.prepare(`
        INSERT INTO admin_center_scan_snapshots (
          snapshotId, runId, centerCode, scanScope, scanIncludeMakeup,
          ruleVersion, sourceCompletenessJson, kpisJson, itemsJson,
          classesJson, bcnbVerifiedAt, createdAt
        )
        VALUES (
          ?, ?, ?, ?, ?,
          ?, ?, ?, ?,
          ?, ?, COALESCE(?, datetime('now', 'localtime'))
        )
      `).run(
        snapshotId,
        runId,
        centerCode,
        scanScope,
        scanIncludeMakeup,
        ruleVersion,
        String(params.sourceCompletenessJson || "{}"),
        String(params.kpisJson || "{}"),
        String(params.itemsJson || "[]"),
        String(params.classesJson || "[]"),
        params.bcnbVerifiedAt ?? null,
        explicitCreatedAt
      );

      if (Array.isArray(params.pruneCenterClassesKeepList)) {
        const normalizedKeep = Array.from(
          new Set(
            params.pruneCenterClassesKeepList
              .map((c) => String(c || "").trim().toUpperCase())
              .filter(Boolean)
          )
        );
        if (normalizedKeep.length > 0) {
          const placeholders = normalizedKeep.map(() => "?").join(", ");
          db.prepare(
            `DELETE FROM admin_center_classes WHERE centerCode = ? AND classCode NOT IN (${placeholders})`
          ).run(centerCode, ...normalizedKeep);
        }
      }

      return db
        .prepare(`SELECT * FROM admin_center_scan_snapshots WHERE snapshotId = ?`)
        .get(snapshotId) as AdminCenterScanSnapshotRecord;
    });
  },

  getScanSnapshotById(snapshotId: string): AdminCenterScanSnapshotRecord | undefined {
    const db = getDb();
    const cleanId = String(snapshotId || "").trim();
    if (!cleanId) return undefined;
    return db
      .prepare(`SELECT * FROM admin_center_scan_snapshots WHERE snapshotId = ?`)
      .get(cleanId) as AdminCenterScanSnapshotRecord | undefined;
  },

  getLatestScanSnapshot(
    rawCenterCode: string,
    opts?: { scanIncludeMakeup?: boolean; ruleVersion?: string }
  ): AdminCenterScanSnapshotRecord | undefined {
    const db = getDb();
    const centerCode = String(rawCenterCode || "").trim().toUpperCase();
    if (!centerCode) return undefined;

    const conditions: string[] = [`centerCode = ?`];
    const params: unknown[] = [centerCode];

    if (opts?.scanIncludeMakeup !== undefined) {
      conditions.push(`scanIncludeMakeup = ?`);
      params.push(opts.scanIncludeMakeup ? 1 : 0);
    }
    if (opts?.ruleVersion) {
      conditions.push(`ruleVersion = ?`);
      params.push(String(opts.ruleVersion).trim());
    }

    return db
      .prepare(
        `SELECT * FROM admin_center_scan_snapshots
         WHERE ${conditions.join(" AND ")}
         ORDER BY createdAt DESC, rowid DESC
         LIMIT 1`
      )
      .get(...params) as AdminCenterScanSnapshotRecord | undefined;
  },

  getPreviousScanSnapshot(
    rawCenterCode: string,
    beforeSnapshotId: string,
    opts?: { scanIncludeMakeup?: boolean; ruleVersion?: string }
  ): AdminCenterScanSnapshotRecord | undefined {
    const db = getDb();
    const centerCode = String(rawCenterCode || "").trim().toUpperCase();
    const cleanSnapshotId = String(beforeSnapshotId || "").trim();
    if (!centerCode || !cleanSnapshotId) return undefined;

    const anchor = db
      .prepare(
        `SELECT rowid AS _rowid, createdAt
         FROM admin_center_scan_snapshots
         WHERE snapshotId = ? AND centerCode = ?`
      )
      .get(cleanSnapshotId, centerCode) as { _rowid: number; createdAt: string } | undefined;
    if (!anchor) return undefined;

    const conditions: string[] = [
      `centerCode = ?`,
      `(createdAt < ? OR (createdAt = ? AND rowid < ?))`,
    ];
    const params: unknown[] = [
      centerCode,
      anchor.createdAt,
      anchor.createdAt,
      anchor._rowid,
    ];

    if (opts?.scanIncludeMakeup !== undefined) {
      conditions.push(`scanIncludeMakeup = ?`);
      params.push(opts.scanIncludeMakeup ? 1 : 0);
    }
    if (opts?.ruleVersion) {
      conditions.push(`ruleVersion = ?`);
      params.push(String(opts.ruleVersion).trim());
    }

    return db
      .prepare(
        `SELECT * FROM admin_center_scan_snapshots
         WHERE ${conditions.join(" AND ")}
         ORDER BY createdAt DESC, rowid DESC
         LIMIT 1`
      )
      .get(...params) as AdminCenterScanSnapshotRecord | undefined;
  },

  listScanSnapshots(
    rawCenterCode: string,
    limit: number = 20
  ): AdminCenterScanSnapshotRecord[] {
    const db = getDb();
    const centerCode = String(rawCenterCode || "").trim().toUpperCase();
    if (!centerCode) return [];
    const safeLimit = Math.max(1, Math.min(200, Math.floor(Number(limit) || 20)));
    return db
      .prepare(
        `SELECT * FROM admin_center_scan_snapshots
         WHERE centerCode = ?
         ORDER BY createdAt DESC, rowid DESC
         LIMIT ?`
      )
      .all(centerCode, safeLimit) as AdminCenterScanSnapshotRecord[];
  },

  getLatestClassUpdatedAt(rawCenterCode: string): string | null {
    const db = getDb();
    const centerCode = String(rawCenterCode || "").trim().toUpperCase();
    if (!centerCode) return null;
    const row = db
      .prepare(
        `SELECT MAX(updatedAt) AS latestUpdatedAt
         FROM admin_center_classes
         WHERE centerCode = ?`
      )
      .get(centerCode) as { latestUpdatedAt: string | null } | undefined;
    return row?.latestUpdatedAt ? String(row.latestUpdatedAt) : null;
  },

  // ==========================================
  // ĐỢT 2B: LEASE LOCKS WITH FENCING TOKEN
  // ==========================================

  acquireAdminScanLock(params: AdminAcquireScanLockParams): AdminAcquireScanLockResult {
    const db = getDb();
    const centerCode = String(params.centerCode || "").trim().toUpperCase();
    const ownerId = String(params.ownerId || "").trim();
    const mode = String(params.mode || "").trim();
    const ownerPid = Math.floor(Number(params.ownerPid));
    if (!centerCode) {
      throw new Error("[adminCenterRepo.acquireAdminScanLock] Thiếu centerCode.");
    }
    if (!ownerId) {
      throw new Error("[adminCenterRepo.acquireAdminScanLock] Thiếu ownerId.");
    }
    if (!mode) {
      throw new Error("[adminCenterRepo.acquireAdminScanLock] Thiếu mode.");
    }
    if (!Number.isSafeInteger(ownerPid) || ownerPid < 0) {
      throw new Error("[adminCenterRepo.acquireAdminScanLock] ownerPid không hợp lệ.");
    }

    const leaseMsRaw =
      params.leaseMs !== undefined ? Number(params.leaseMs) : DEFAULT_ADMIN_SCAN_LOCK_LEASE_MS;
    const safeLeaseMs =
      Number.isFinite(leaseMsRaw) && leaseMsRaw >= 1
        ? Math.floor(leaseMsRaw)
        : DEFAULT_ADMIN_SCAN_LOCK_LEASE_MS;
    const lockKey = buildAdminScanLockKey(centerCode, params.lockKey);
    const { nowMs, nowIso } = resolveAdminNowTimestamp(params.nowIso);
    const leaseExpiresAt = new Date(nowMs + safeLeaseMs).toISOString();

    return runImmediateTransaction(db, () => {
      const existing = db
        .prepare(`SELECT * FROM admin_scan_locks WHERE lockKey = ?`)
        .get(lockKey) as AdminScanLockRecord | undefined;

      if (existing && existing.releasedAt === null) {
        const existingExpiresMs = parseDbTimestampMs(existing.leaseExpiresAt);
        if (Number.isFinite(existingExpiresMs) && existingExpiresMs > nowMs) {
          return {
            acquired: false as const,
            lockKey,
            heldBy: {
              ownerId: existing.ownerId,
              ownerPid: Number(existing.ownerPid),
              mode: existing.mode,
              leaseExpiresAt: existing.leaseExpiresAt,
              fencingToken: Number(existing.fencingToken),
            },
          };
        }
      }

      const nextFencingToken = existing ? Number(existing.fencingToken || 0) + 1 : 1;

      db.prepare(`
        INSERT INTO admin_scan_locks (
          lockKey, centerCode, ownerId, ownerPid, mode, fencingToken,
          acquiredAt, leaseExpiresAt, heartbeatAt, releasedAt
        )
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NULL)
        ON CONFLICT(lockKey) DO UPDATE SET
          centerCode = excluded.centerCode,
          ownerId = excluded.ownerId,
          ownerPid = excluded.ownerPid,
          mode = excluded.mode,
          fencingToken = excluded.fencingToken,
          acquiredAt = excluded.acquiredAt,
          leaseExpiresAt = excluded.leaseExpiresAt,
          heartbeatAt = excluded.heartbeatAt,
          releasedAt = NULL
      `).run(
        lockKey,
        centerCode,
        ownerId,
        ownerPid,
        mode,
        nextFencingToken,
        nowIso,
        leaseExpiresAt,
        nowIso
      );

      return {
        acquired: true as const,
        lockKey,
        ownerId,
        fencingToken: nextFencingToken,
        leaseExpiresAt,
      };
    });
  },

  renewAdminScanLock(params: AdminRenewScanLockParams): AdminRenewScanLockResult {
    const db = getDb();
    const lockKey = String(params.lockKey || "").trim();
    const ownerId = String(params.ownerId || "").trim();
    const fencingToken = Math.floor(Number(params.fencingToken));

    if (!lockKey || !ownerId || !Number.isSafeInteger(fencingToken) || fencingToken < 1) {
      return {
        renewed: false,
        lockKey,
        ownerId,
        fencingToken: Number.isFinite(fencingToken) ? fencingToken : 0,
        leaseExpiresAt: null,
        reason: "INVALID_LOCK_CREDENTIALS",
      };
    }

    const leaseMsRaw =
      params.leaseMs !== undefined ? Number(params.leaseMs) : DEFAULT_ADMIN_SCAN_LOCK_LEASE_MS;
    const safeLeaseMs =
      Number.isFinite(leaseMsRaw) && leaseMsRaw >= 1
        ? Math.floor(leaseMsRaw)
        : DEFAULT_ADMIN_SCAN_LOCK_LEASE_MS;
    const { nowMs, nowIso } = resolveAdminNowTimestamp(params.nowIso);
    const nextLeaseExpiresAt = new Date(nowMs + safeLeaseMs).toISOString();

    return runImmediateTransaction(db, () => {
      const existing = db
        .prepare(`SELECT * FROM admin_scan_locks WHERE lockKey = ?`)
        .get(lockKey) as AdminScanLockRecord | undefined;

      if (!existing) {
        return {
          renewed: false,
          lockKey,
          ownerId,
          fencingToken,
          leaseExpiresAt: null,
          reason: "LOCK_NOT_FOUND",
        };
      }
      if (existing.releasedAt !== null) {
        return {
          renewed: false,
          lockKey,
          ownerId,
          fencingToken,
          leaseExpiresAt: null,
          reason: "LOCK_ALREADY_RELEASED",
        };
      }
      if (existing.ownerId !== ownerId || Number(existing.fencingToken) !== fencingToken) {
        return {
          renewed: false,
          lockKey,
          ownerId,
          fencingToken,
          leaseExpiresAt: null,
          reason: "FENCING_TOKEN_OR_OWNER_MISMATCH",
        };
      }
      const existingExpiresMs = parseDbTimestampMs(existing.leaseExpiresAt);
      if (!Number.isFinite(existingExpiresMs) || existingExpiresMs <= nowMs) {
        return {
          renewed: false,
          lockKey,
          ownerId,
          fencingToken,
          leaseExpiresAt: null,
          reason: "LEASE_EXPIRED",
        };
      }

      const res = db
        .prepare(`
          UPDATE admin_scan_locks
          SET heartbeatAt = ?,
              leaseExpiresAt = ?
          WHERE lockKey = ? AND ownerId = ? AND fencingToken = ? AND releasedAt IS NULL
        `)
        .run(nowIso, nextLeaseExpiresAt, lockKey, ownerId, fencingToken);

      if (res.changes !== 1) {
        return {
          renewed: false,
          lockKey,
          ownerId,
          fencingToken,
          leaseExpiresAt: null,
          reason: "RENEW_CONFLICT",
        };
      }

      return {
        renewed: true,
        lockKey,
        ownerId,
        fencingToken,
        leaseExpiresAt: nextLeaseExpiresAt,
      };
    });
  },

  assertAdminScanLockOwner(params: AdminScanLockOwnerCheckParams): boolean {
    const db = getDb();
    const lockKey = String(params.lockKey || "").trim();
    const ownerId = String(params.ownerId || "").trim();
    const fencingToken = Math.floor(Number(params.fencingToken));
    if (!lockKey || !ownerId || !Number.isSafeInteger(fencingToken) || fencingToken < 1) {
      return false;
    }

    const { nowMs } = resolveAdminNowTimestamp(params.nowIso);
    const existing = db
      .prepare(`SELECT * FROM admin_scan_locks WHERE lockKey = ?`)
      .get(lockKey) as AdminScanLockRecord | undefined;

    if (!existing || existing.releasedAt !== null) return false;
    if (existing.ownerId !== ownerId) return false;
    if (Number(existing.fencingToken) !== fencingToken) return false;

    const existingExpiresMs = parseDbTimestampMs(existing.leaseExpiresAt);
    return Number.isFinite(existingExpiresMs) && existingExpiresMs > nowMs;
  },

  releaseAdminScanLock(params: AdminScanLockOwnerCheckParams): boolean {
    const db = getDb();
    const lockKey = String(params.lockKey || "").trim();
    const ownerId = String(params.ownerId || "").trim();
    const fencingToken = Math.floor(Number(params.fencingToken));
    if (!lockKey || !ownerId || !Number.isSafeInteger(fencingToken) || fencingToken < 1) {
      return false;
    }

    const { nowIso } = resolveAdminNowTimestamp(params.nowIso);
    return runImmediateTransaction(db, () => {
      const res = db
        .prepare(`
          UPDATE admin_scan_locks
          SET releasedAt = ?
          WHERE lockKey = ? AND ownerId = ? AND fencingToken = ? AND releasedAt IS NULL
        `)
        .run(nowIso, lockKey, ownerId, fencingToken);
      return res.changes > 0;
    });
  },

  getActiveAdminScanLock(
    rawCenterCode: string,
    explicitNowIso?: string
  ): AdminScanLockRecord | undefined {
    const db = getDb();
    const centerCode = String(rawCenterCode || "").trim().toUpperCase();
    if (!centerCode) return undefined;
    const { nowMs } = resolveAdminNowTimestamp(explicitNowIso);
    const rows = db
      .prepare(`
        SELECT * FROM admin_scan_locks
        WHERE centerCode = ? AND releasedAt IS NULL
        ORDER BY fencingToken DESC
      `)
      .all(centerCode) as AdminScanLockRecord[];
    for (const row of rows) {
      const expiresMs = parseDbTimestampMs(row.leaseExpiresAt);
      if (Number.isFinite(expiresMs) && expiresMs > nowMs) {
        return row;
      }
    }
    return undefined;
  },

  // ==========================================
  // ĐỢT 2B: AUTO-SYNC SLOTS & HISTORY
  // ==========================================

  tryClaimAutoSyncSlot(
    params: AdminTryClaimAutoSyncSlotParams
  ): AdminTryClaimAutoSyncSlotResult {
    const db = getDb();
    const centerCode = String(params.centerCode || "").trim().toUpperCase();
    const slotKey = String(params.slotKey || "").trim();
    if (!centerCode) {
      throw new Error("[adminCenterRepo.tryClaimAutoSyncSlot] Thiếu centerCode.");
    }
    if (!slotKey) {
      throw new Error("[adminCenterRepo.tryClaimAutoSyncSlot] Thiếu slotKey.");
    }

    const includeMakeupClasses = params.includeMakeupClasses ? 1 : 0;
    const status = String(params.status || "RUNNING").trim() || "RUNNING";
    const reason = String(params.reason || "").trim();
    const { nowIso } = resolveAdminNowTimestamp(params.nowIso);

    return runImmediateTransaction(db, () => {
      const res = db
        .prepare(`
          INSERT OR IGNORE INTO admin_auto_sync_runs (
            centerCode, slotKey, status, reason, runId,
            includeMakeupClasses, createdAt, updatedAt
          )
          VALUES (?, ?, ?, ?, NULL, ?, ?, ?)
        `)
        .run(centerCode, slotKey, status, reason, includeMakeupClasses, nowIso, nowIso);

      const row = db
        .prepare(
          `SELECT * FROM admin_auto_sync_runs WHERE centerCode = ? AND slotKey = ?`
        )
        .get(centerCode, slotKey) as AdminAutoSyncRunRecord | undefined;

      if (res.changes === 1 && row) {
        return { claimed: true as const, record: row };
      }
      return { claimed: false as const, existing: row };
    });
  },

  updateAutoSyncSlotResult(
    params: AdminUpdateAutoSyncSlotResultParams
  ): AdminAutoSyncRunRecord | undefined {
    const db = getDb();
    const centerCode = String(params.centerCode || "").trim().toUpperCase();
    const slotKey = String(params.slotKey || "").trim();
    const status = String(params.status || "").trim();
    const reason = String(params.reason ?? "").trim();
    if (!centerCode || !slotKey || !status) {
      throw new Error(
        "[adminCenterRepo.updateAutoSyncSlotResult] Thiếu centerCode, slotKey hoặc status."
      );
    }

    const { nowIso } = resolveAdminNowTimestamp(params.nowIso);

    return runImmediateTransaction(db, () => {
      const existing = db
        .prepare(
          `SELECT * FROM admin_auto_sync_runs WHERE centerCode = ? AND slotKey = ?`
        )
        .get(centerCode, slotKey) as AdminAutoSyncRunRecord | undefined;
      if (!existing) return undefined;

      const nextRunId =
        params.runId !== undefined
          ? params.runId === null
            ? null
            : String(params.runId).trim() || null
          : existing.runId;

      db.prepare(`
        UPDATE admin_auto_sync_runs
        SET status = ?,
            reason = ?,
            runId = ?,
            updatedAt = ?
        WHERE centerCode = ? AND slotKey = ?
      `).run(status, reason, nextRunId, nowIso, centerCode, slotKey);

      return db
        .prepare(
          `SELECT * FROM admin_auto_sync_runs WHERE centerCode = ? AND slotKey = ?`
        )
        .get(centerCode, slotKey) as AdminAutoSyncRunRecord | undefined;
    });
  },

  recoverStaleRunningAutoSyncRuns(
    rawCenterCode: string,
    opts?: { excludeSlotKeys?: string[]; reason?: string; nowIso?: string }
  ): { recoveredCount: number; recoveredSlotKeys: string[] } {
    const db = getDb();
    const centerCode = String(rawCenterCode || "").trim().toUpperCase();
    if (!centerCode) {
      return { recoveredCount: 0, recoveredSlotKeys: [] };
    }

    const excludeSet = new Set(
      (opts?.excludeSlotKeys || [])
        .map((k) => String(k || "").trim())
        .filter(Boolean)
    );

    // Fast read-only short-circuit when 0 candidate RUNNING rows exist
    const precheckRows = db
      .prepare(
        `SELECT slotKey FROM admin_auto_sync_runs WHERE centerCode = ? AND status = 'RUNNING'`
      )
      .all(centerCode) as Array<{ slotKey: string }>;
    const hasCandidate = precheckRows.some((r) => {
      const sk = String(r.slotKey || "").trim();
      return sk.length > 0 && !excludeSet.has(sk);
    });
    if (!hasCandidate) {
      return { recoveredCount: 0, recoveredSlotKeys: [] };
    }

    const { nowIso } = resolveAdminNowTimestamp(opts?.nowIso);
    const reason =
      redactSecrets(String(opts?.reason || "INTERRUPTED_BEFORE_COMPLETION").trim()) ||
      "INTERRUPTED_BEFORE_COMPLETION";

    return runImmediateTransaction(db, () => {
      const runningRows = db
        .prepare(
          `SELECT slotKey FROM admin_auto_sync_runs WHERE centerCode = ? AND status = 'RUNNING'`
        )
        .all(centerCode) as Array<{ slotKey: string }>;
      const recoveredSlotKeys: string[] = [];
      const updateStmt = db.prepare(`
        UPDATE admin_auto_sync_runs
        SET status = 'FAILED',
            reason = ?,
            updatedAt = ?
        WHERE centerCode = ?
          AND slotKey = ?
          AND status = 'RUNNING'
      `);

      for (const row of runningRows) {
        const sk = String(row.slotKey || "").trim();
        if (!sk || excludeSet.has(sk)) continue;
        const res = updateStmt.run(reason, nowIso, centerCode, sk);
        if (res.changes > 0) {
          recoveredSlotKeys.push(sk);
        }
      }

      return {
        recoveredCount: recoveredSlotKeys.length,
        recoveredSlotKeys,
      };
    });
  },

  listAutoSyncRuns(rawCenterCode: string, limit: number = 20): AdminAutoSyncRunRecord[] {
    const db = getDb();
    const centerCode = String(rawCenterCode || "").trim().toUpperCase();
    if (!centerCode) return [];
    const safeLimit = Math.max(1, Math.min(200, Math.floor(Number(limit) || 20)));
    return db
      .prepare(`
        SELECT * FROM admin_auto_sync_runs
        WHERE centerCode = ?
        ORDER BY id DESC
        LIMIT ?
      `)
      .all(centerCode, safeLimit) as AdminAutoSyncRunRecord[];
  },

  // ==========================================
  // ĐỢT 2B: EMAIL PREVIEWS & INTENT LEDGER (0 RAW EMAILS)
  // ==========================================

  createEmailPreviewToken(
    params: AdminCreateEmailPreviewTokenParams
  ): AdminEmailPreviewTokenRecord {
    const db = getDb();
    const tokenSha256 = normalizeRequiredSha256Hex(params.tokenSha256, "tokenSha256");
    const kind = String(params.kind || "").trim();
    const centerCode = String(params.centerCode || "").trim().toUpperCase();
    const snapshotId = String(params.snapshotId || "").trim();
    const mode = String(params.mode || "official").trim() || "official";
    const previewDigest = String(params.previewDigest || "").trim();
    const payloadJson = String(params.payloadJson || "");
    const expiresAtRaw = String(params.expiresAt || "").trim();
    const expiresAtMs = parseDbTimestampMs(expiresAtRaw);

    if (!kind) {
      throw new Error("[adminCenterRepo.createEmailPreviewToken] Thiếu kind.");
    }
    if (!centerCode) {
      throw new Error("[adminCenterRepo.createEmailPreviewToken] Thiếu centerCode.");
    }
    if (!snapshotId) {
      throw new Error("[adminCenterRepo.createEmailPreviewToken] Thiếu snapshotId.");
    }
    if (!previewDigest) {
      throw new Error("[adminCenterRepo.createEmailPreviewToken] Thiếu previewDigest.");
    }
    if (!payloadJson) {
      throw new Error("[adminCenterRepo.createEmailPreviewToken] Thiếu payloadJson.");
    }
    if (!Number.isFinite(expiresAtMs)) {
      throw new Error("[adminCenterRepo.createEmailPreviewToken] expiresAt không hợp lệ.");
    }

    const expiresAt = new Date(expiresAtMs).toISOString();
    const { nowIso } = resolveAdminNowTimestamp(params.nowIso);

    return runImmediateTransaction(db, () => {
      db.prepare(`
        INSERT INTO admin_email_preview_tokens (
          tokenSha256, kind, centerCode, snapshotId, mode,
          previewDigest, payloadJson, expiresAt, consumedAt, createdAt
        )
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, ?)
      `).run(
        tokenSha256,
        kind,
        centerCode,
        snapshotId,
        mode,
        previewDigest,
        payloadJson,
        expiresAt,
        nowIso
      );

      return db
        .prepare(`SELECT * FROM admin_email_preview_tokens WHERE tokenSha256 = ?`)
        .get(tokenSha256) as AdminEmailPreviewTokenRecord;
    });
  },

  getEmailPreviewToken(rawTokenSha256: string): AdminEmailPreviewTokenRecord | undefined {
    const db = getDb();
    const clean = String(rawTokenSha256 || "").trim().toLowerCase();
    if (!SHA256_HEX_REGEX.test(clean)) return undefined;
    return db
      .prepare(`SELECT * FROM admin_email_preview_tokens WHERE tokenSha256 = ?`)
      .get(clean) as AdminEmailPreviewTokenRecord | undefined;
  },

  consumeEmailPreviewToken(
    rawTokenSha256: string,
    expectedPreviewDigest: string,
    explicitNowIso?: string
  ): AdminConsumeEmailPreviewTokenResult {
    const db = getDb();
    const tokenSha256 = String(rawTokenSha256 || "").trim().toLowerCase();
    const cleanDigest = String(expectedPreviewDigest || "").trim();
    if (!SHA256_HEX_REGEX.test(tokenSha256) || !cleanDigest) {
      return {
        ok: false,
        code: "PREVIEW_TOKEN_INVALID",
        error: "Mã xác nhận bản xem trước (previewToken) hoặc previewDigest không hợp lệ.",
      };
    }

    const { nowMs, nowIso } = resolveAdminNowTimestamp(explicitNowIso);

    return runImmediateTransaction(db, () => {
      const existing = db
        .prepare(`SELECT * FROM admin_email_preview_tokens WHERE tokenSha256 = ?`)
        .get(tokenSha256) as AdminEmailPreviewTokenRecord | undefined;

      if (!existing) {
        return {
          ok: false as const,
          code: "PREVIEW_TOKEN_NOT_FOUND" as const,
          error: "Không tìm thấy bản xem trước email tương ứng — vui lòng tạo xem trước mới.",
        };
      }
      if (existing.consumedAt !== null) {
        return {
          ok: false as const,
          code: "PREVIEW_TOKEN_ALREADY_CONSUMED" as const,
          error: "Bản xem trước email này đã được sử dụng (mỗi mã chỉ dùng 1 lần).",
          record: existing,
        };
      }

      const expiresMs = parseDbTimestampMs(existing.expiresAt);
      if (!Number.isFinite(expiresMs) || expiresMs <= nowMs) {
        return {
          ok: false as const,
          code: "PREVIEW_TOKEN_EXPIRED" as const,
          error: "Bản xem trước email đã hết hiệu lực — vui lòng xem trước lại trước khi gửi.",
          record: existing,
        };
      }

      if (existing.previewDigest !== cleanDigest) {
        return {
          ok: false as const,
          code: "PREVIEW_DIGEST_MISMATCH" as const,
          error: "Nội dung email đã thay đổi so với bản xem trước đã duyệt (previewDigest không khớp).",
          record: existing,
        };
      }

      const res = db
        .prepare(`
          UPDATE admin_email_preview_tokens
          SET consumedAt = ?
          WHERE tokenSha256 = ? AND consumedAt IS NULL
        `)
        .run(nowIso, tokenSha256);

      if (res.changes !== 1) {
        return {
          ok: false as const,
          code: "PREVIEW_TOKEN_ALREADY_CONSUMED" as const,
          error: "Bản xem trước email vừa được tiêu thụ bởi một yêu cầu khác.",
          record: existing,
        };
      }

      const updated = db
        .prepare(`SELECT * FROM admin_email_preview_tokens WHERE tokenSha256 = ?`)
        .get(tokenSha256) as AdminEmailPreviewTokenRecord;

      return {
        ok: true as const,
        record: updated,
      };
    });
  },

  reserveEmailSendIntent(
    params: AdminReserveEmailSendIntentParams
  ): AdminReserveEmailSendIntentResult {
    const db = getDb();
    const centerCode = String(params.centerCode || "").trim().toUpperCase();
    const kind = String(params.kind || "").trim();
    const snapshotId = String(params.snapshotId || "").trim();
    const targetKey = String(params.targetKey || "").trim();
    const recipientSha256 = normalizeRequiredSha256Hex(
      params.recipientSha256,
      "recipientSha256"
    );
    const previewTokenSha256 =
      params.previewTokenSha256 !== undefined && params.previewTokenSha256 !== null && String(params.previewTokenSha256).trim() !== ""
        ? normalizeRequiredSha256Hex(params.previewTokenSha256, "previewTokenSha256")
        : null;
    const previewDigest = String(params.previewDigest || "").trim();
    const contentSha256 = String(params.contentSha256 || "").trim();
    const csvSha256 =
      params.csvSha256 !== undefined && params.csvSha256 !== null && String(params.csvSha256).trim() !== ""
        ? String(params.csvSha256).trim().toLowerCase()
        : null;
    const batchUuid =
      params.batchUuid !== undefined && params.batchUuid !== null && String(params.batchUuid).trim() !== ""
        ? String(params.batchUuid).trim()
        : null;
    const mode = String(params.mode || "official").trim() || "official";
    const issueCount = Math.max(0, Math.floor(Number(params.issueCount || 0)));
    const duplicateWindowSecondsRaw =
      params.duplicateWindowSeconds !== undefined
        ? Number(params.duplicateWindowSeconds)
        : DEFAULT_EMAIL_DUPLICATE_WINDOW_SECONDS;
    const duplicateWindowSeconds =
      Number.isFinite(duplicateWindowSecondsRaw) && duplicateWindowSecondsRaw >= 0
        ? Math.floor(duplicateWindowSecondsRaw)
        : DEFAULT_EMAIL_DUPLICATE_WINDOW_SECONDS;
    const confirmDuplicate = params.confirmDuplicate === true;

    if (!centerCode || !kind || !snapshotId || !targetKey || !previewDigest || !contentSha256) {
      throw new Error(
        "[adminCenterRepo.reserveEmailSendIntent] Thiếu trường bắt buộc (centerCode, kind, snapshotId, targetKey, previewDigest, contentSha256)."
      );
    }

    const auditUuid =
      String(params.auditUuid || "").trim() || `em_${crypto.randomUUID()}`;
    const { nowMs, nowIso } = resolveAdminNowTimestamp(params.nowIso);

    const matchKinds = Array.from(
      new Set(
        (Array.isArray(params.duplicateMatchKinds) && params.duplicateMatchKinds.length > 0
          ? params.duplicateMatchKinds
          : [kind]
        )
          .map((k) => String(k || "").trim())
          .filter(Boolean)
      )
    );

    return runImmediateTransaction(db, () => {
      // (a) Permanent unresolved block across single AND batch, regardless of 300s or confirmDuplicate
      const unresolved = db
        .prepare(`
          SELECT auditUuid, deliveryStatus
          FROM admin_email_audit_logs
          WHERE centerCode = ?
            AND recipientSha256 = ?
            AND deliveryStatus IN ('SENDING', 'UNKNOWN')
            AND reconciledAt IS NULL
          ORDER BY id DESC
          LIMIT 1
        `)
        .get(centerCode, recipientSha256) as
        | { auditUuid: string; deliveryStatus: string }
        | undefined;

      if (unresolved) {
        return {
          ok: false as const,
          code: "UNRESOLVED_EMAIL_PENDING_RECONCILE" as const,
          existingAuditUuid: unresolved.auditUuid,
          existingDeliveryStatus: unresolved.deliveryStatus,
          error: `Đang có bản ghi gửi email chưa đối chiếu (${unresolved.deliveryStatus}, mã ${unresolved.auditUuid}) cho người nhận này — khóa gửi mới cho đến khi đối chiếu xong.`,
        };
      }

      // (b) 300s duplicate window guard (unless confirmDuplicate === true)
      if (!confirmDuplicate && duplicateWindowSeconds > 0 && matchKinds.length > 0) {
        const placeholders = matchKinds.map(() => "?").join(", ");
        const recentSentRows = db
          .prepare(`
            SELECT auditUuid, createdAt
            FROM admin_email_audit_logs
            WHERE centerCode = ?
              AND recipientSha256 = ?
              AND kind IN (${placeholders})
              AND deliveryStatus IN ('SENT_SMTP', 'PARTIAL', 'RECONCILED_CONFIRMED_SENT')
            ORDER BY id DESC
            LIMIT 20
          `)
          .all(centerCode, recipientSha256, ...matchKinds) as Array<{
          auditUuid: string;
          createdAt: string;
        }>;

        for (const row of recentSentRows) {
          const sentMs = parseDbTimestampMs(row.createdAt);
          if (!Number.isFinite(sentMs)) continue;
          const diffMs = nowMs - sentMs;
          if (diffMs >= -60_000 && diffMs < duplicateWindowSeconds * 1000) {
            const secondsAgo = Math.max(0, Math.floor(diffMs / 1000));
            return {
              ok: false as const,
              code: "DUPLICATE_EMAIL_WINDOW_300S" as const,
              existingAuditUuid: row.auditUuid,
              secondsAgo,
              error: `Người nhận này vừa được gửi email cùng loại cách đây ${secondsAgo} giây (trong cửa sổ chống gửi trùng ${duplicateWindowSeconds} giây).`,
            };
          }
        }
      }

      // (c) Durable intent reservation: insert SENDING row atomically BEFORE SMTP call
      db.prepare(`
        INSERT INTO admin_email_audit_logs (
          auditUuid, kind, batchUuid, centerCode, snapshotId, targetKey,
          recipientSha256, previewTokenSha256, previewDigest, contentSha256,
          csvSha256, mode, deliveryStatus, acceptedCount, rejectedCount,
          issueCount, errorMessage, reconciledAt, reconciledBy, reconcileNote,
          createdAt, updatedAt
        )
        VALUES (
          ?, ?, ?, ?, ?, ?,
          ?, ?, ?, ?,
          ?, ?, 'SENDING', 0, 0,
          ?, NULL, NULL, NULL, NULL,
          ?, ?
        )
      `).run(
        auditUuid,
        kind,
        batchUuid,
        centerCode,
        snapshotId,
        targetKey,
        recipientSha256,
        previewTokenSha256,
        previewDigest,
        contentSha256,
        csvSha256,
        mode,
        issueCount,
        nowIso,
        nowIso
      );

      const inserted = db
        .prepare(`SELECT * FROM admin_email_audit_logs WHERE auditUuid = ?`)
        .get(auditUuid) as AdminEmailAuditLogRecord;

      return {
        ok: true as const,
        auditUuid,
        record: inserted,
      };
    });
  },

  finalizeEmailSendAudit(
    params: AdminFinalizeEmailSendAuditParams
  ): AdminEmailAuditLogRecord | undefined {
    const db = getDb();
    const auditUuid = String(params.auditUuid || "").trim();
    const deliveryStatus = String(params.deliveryStatus || "").trim();
    if (!auditUuid) {
      throw new Error("[adminCenterRepo.finalizeEmailSendAudit] Thiếu auditUuid.");
    }
    if (!FINALIZABLE_EMAIL_DELIVERY_STATUSES.has(deliveryStatus)) {
      throw new Error(
        `[adminCenterRepo.finalizeEmailSendAudit] deliveryStatus không hợp lệ: "${deliveryStatus}".`
      );
    }

    const { nowIso } = resolveAdminNowTimestamp(params.nowIso);

    return runImmediateTransaction(db, () => {
      const existing = db
        .prepare(`SELECT * FROM admin_email_audit_logs WHERE auditUuid = ?`)
        .get(auditUuid) as AdminEmailAuditLogRecord | undefined;
      if (!existing) return undefined;

      const acceptedCount =
        params.acceptedCount !== undefined
          ? Math.max(0, Math.floor(Number(params.acceptedCount) || 0))
          : Number(existing.acceptedCount || 0);
      const rejectedCount =
        params.rejectedCount !== undefined
          ? Math.max(0, Math.floor(Number(params.rejectedCount) || 0))
          : Number(existing.rejectedCount || 0);

      // Item #3 defense-in-depth contradiction guard:
      // If an operator manually marked a row RECONCILED_CONFIRMED_NOT_SENT, yet SMTP actually
      // accepted the email (SENT_SMTP or PARTIAL), NEVER silently discard that delivery evidence!
      // Reopen the row to UNKNOWN (clearing reconciledAt/reconciledBy) while preserving BOTH evidences.
      if (
        existing.reconciledAt !== null &&
        existing.deliveryStatus === "RECONCILED_CONFIRMED_NOT_SENT" &&
        (deliveryStatus === "SENT_SMTP" || deliveryStatus === "PARTIAL")
      ) {
        const priorNote = String(existing.reconcileNote || "").trim();
        const conflictLead = `[LATE_SMTP_CONFLICT] Máy chủ SMTP đã xác nhận nhận thư (${deliveryStatus}, nhận=${acceptedCount}, từ chối=${rejectedCount}) sau khi đối chiếu thủ công là chưa gửi — đã mở lại UNKNOWN để đối chiếu lại.`;
        const combinedMsg = sanitizeEmailAuditLogText(
          priorNote ? `${conflictLead} | Ghi chú đối chiếu trước đó: ${priorNote}` : conflictLead,
          2000
        );

        db.prepare(`
          UPDATE admin_email_audit_logs
          SET deliveryStatus = 'UNKNOWN',
              acceptedCount = ?,
              rejectedCount = ?,
              errorMessage = ?,
              reconciledAt = NULL,
              reconciledBy = NULL,
              updatedAt = ?
          WHERE auditUuid = ?
            AND deliveryStatus = 'RECONCILED_CONFIRMED_NOT_SENT'
            AND reconciledAt IS NOT NULL
        `).run(acceptedCount, rejectedCount, combinedMsg, nowIso, auditUuid);

        return db
          .prepare(`SELECT * FROM admin_email_audit_logs WHERE auditUuid = ?`)
          .get(auditUuid) as AdminEmailAuditLogRecord | undefined;
      }

      // P2-1: Never overwrite RECONCILED_CONFIRMED_SENT or any non-SENDING finalized row
      if (existing.reconciledAt !== null || existing.deliveryStatus !== "SENDING") {
        return existing;
      }

      const errorMessage =
        params.errorMessage !== undefined
          ? params.errorMessage === null || String(params.errorMessage).trim() === ""
            ? null
            : sanitizeEmailAuditLogText(params.errorMessage, 2000) || null
          : existing.errorMessage;

      db.prepare(`
        UPDATE admin_email_audit_logs
        SET deliveryStatus = ?,
            acceptedCount = ?,
            rejectedCount = ?,
            errorMessage = ?,
            updatedAt = ?
        WHERE auditUuid = ?
          AND deliveryStatus = 'SENDING'
          AND reconciledAt IS NULL
      `).run(deliveryStatus, acceptedCount, rejectedCount, errorMessage, nowIso, auditUuid);

      return db
        .prepare(`SELECT * FROM admin_email_audit_logs WHERE auditUuid = ?`)
        .get(auditUuid) as AdminEmailAuditLogRecord | undefined;
    });
  },

  reconcileEmailAudit(params: AdminReconcileEmailAuditParams): AdminEmailAuditLogRecord {
    const db = getDb();
    const auditUuid = String(params.auditUuid || "").trim();
    const resolvedStatus = String(params.resolvedStatus || "").trim();
    const reconciledBy = sanitizeEmailAuditLogText(params.reconciledBy, 120);
    const reconcileNote = sanitizeEmailAuditLogText(params.reconcileNote, 1000);

    if (!auditUuid) {
      throw new Error("[adminCenterRepo.reconcileEmailAudit] Thiếu auditUuid.");
    }
    if (!RECONCILABLE_TARGET_STATUSES.has(resolvedStatus)) {
      throw new Error(
        `[adminCenterRepo.reconcileEmailAudit] resolvedStatus không hợp lệ (không thể giữ nguyên SENDING/UNKNOWN): "${resolvedStatus}".`
      );
    }
    if (!reconciledBy) {
      throw new Error("[adminCenterRepo.reconcileEmailAudit] Thiếu người đối chiếu (reconciledBy).");
    }
    if (!reconcileNote) {
      throw new Error("[adminCenterRepo.reconcileEmailAudit] Thiếu ghi chú đối chiếu (reconcileNote).");
    }

    const { nowIso } = resolveAdminNowTimestamp(params.nowIso);

    return runImmediateTransaction(db, () => {
      const existing = db
        .prepare(`SELECT * FROM admin_email_audit_logs WHERE auditUuid = ?`)
        .get(auditUuid) as AdminEmailAuditLogRecord | undefined;

      if (!existing) {
        throw new Error(
          `[adminCenterRepo.reconcileEmailAudit] Không tìm thấy bản ghi auditUuid='${auditUuid}'.`
        );
      }
      if (existing.reconciledAt !== null) {
        throw new Error(
          `[adminCenterRepo.reconcileEmailAudit] Bản ghi auditUuid='${auditUuid}' đã được đối chiếu trước đó.`
        );
      }
      if (existing.deliveryStatus !== "SENDING" && existing.deliveryStatus !== "UNKNOWN") {
        throw new Error(
          `[adminCenterRepo.reconcileEmailAudit] Chỉ hỗ trợ đối chiếu bản ghi đang ở trạng thái SENDING hoặc UNKNOWN (hiện tại: ${existing.deliveryStatus}).`
        );
      }

      const acceptedCount =
        params.acceptedCount !== undefined
          ? Math.max(0, Math.floor(Number(params.acceptedCount) || 0))
          : Number(existing.acceptedCount || 0);
      const rejectedCount =
        params.rejectedCount !== undefined
          ? Math.max(0, Math.floor(Number(params.rejectedCount) || 0))
          : Number(existing.rejectedCount || 0);

      const res = db
        .prepare(`
          UPDATE admin_email_audit_logs
          SET deliveryStatus = ?,
              acceptedCount = ?,
              rejectedCount = ?,
              reconciledAt = ?,
              reconciledBy = ?,
              reconcileNote = ?,
              updatedAt = ?
          WHERE auditUuid = ?
            AND reconciledAt IS NULL
            AND deliveryStatus IN ('SENDING', 'UNKNOWN')
        `)
        .run(
          resolvedStatus,
          acceptedCount,
          rejectedCount,
          nowIso,
          reconciledBy,
          reconcileNote,
          nowIso,
          auditUuid
        );

      if (res.changes !== 1) {
        throw new Error(
          `[adminCenterRepo.reconcileEmailAudit] Xung đột cập nhật đối chiếu cho auditUuid='${auditUuid}'.`
        );
      }

      return db
        .prepare(`SELECT * FROM admin_email_audit_logs WHERE auditUuid = ?`)
        .get(auditUuid) as AdminEmailAuditLogRecord;
    });
  },

  getEmailAuditLogByUuid(rawAuditUuid: string): AdminEmailAuditLogRecord | undefined {
    const db = getDb();
    const auditUuid = String(rawAuditUuid || "").trim();
    if (!auditUuid) return undefined;
    return db
      .prepare(`SELECT * FROM admin_email_audit_logs WHERE auditUuid = ?`)
      .get(auditUuid) as AdminEmailAuditLogRecord | undefined;
  },

  listUnresolvedEmailAudits(rawCenterCode: string): AdminEmailAuditLogRecord[] {
    const db = getDb();
    const centerCode = String(rawCenterCode || "").trim().toUpperCase();
    if (!centerCode) return [];
    return db
      .prepare(`
        SELECT * FROM admin_email_audit_logs
        WHERE centerCode = ?
          AND deliveryStatus IN ('SENDING', 'UNKNOWN')
          AND reconciledAt IS NULL
        ORDER BY id DESC
      `)
      .all(centerCode) as AdminEmailAuditLogRecord[];
  },

  listRecentTeacherReminderTimestamps(
    rawCenterCode: string,
    windowSeconds: number = DEFAULT_TEACHER_REMINDER_WINDOW_SECONDS,
    explicitNowIso?: string
  ): Record<string, string> {
    const db = getDb();
    const centerCode = String(rawCenterCode || "").trim().toUpperCase();
    if (!centerCode) return {};

    const safeWindowSec =
      Number.isFinite(Number(windowSeconds)) && Number(windowSeconds) > 0
        ? Math.floor(Number(windowSeconds))
        : DEFAULT_TEACHER_REMINDER_WINDOW_SECONDS;
    const { nowMs } = resolveAdminNowTimestamp(explicitNowIso);

    const rows = db
      .prepare(`
        SELECT targetKey, createdAt
        FROM admin_email_audit_logs
        WHERE centerCode = ?
          AND mode = 'official'
          AND LOWER(kind) NOT LIKE 'manager%'
          AND deliveryStatus IN ('SENT_SMTP', 'PARTIAL', 'RECONCILED_CONFIRMED_SENT')
        ORDER BY id DESC
      `)
      .all(centerCode) as Array<{ targetKey: string; createdAt: string }>;

    const latestByTarget: Record<string, { tsMs: number; iso: string }> = {};
    for (const row of rows) {
      const targetKey = String(row.targetKey || "").trim();
      if (!targetKey) continue;
      const rowMs = parseDbTimestampMs(row.createdAt);
      if (!Number.isFinite(rowMs)) continue;
      const diffMs = nowMs - rowMs;
      if (diffMs < -60_000 || diffMs >= safeWindowSec * 1000) continue;
      const prev = latestByTarget[targetKey];
      if (!prev || rowMs > prev.tsMs) {
        latestByTarget[targetKey] = { tsMs: rowMs, iso: row.createdAt };
      }
    }

    const result: Record<string, string> = {};
    for (const [targetKey, entry] of Object.entries(latestByTarget)) {
      result[targetKey] = entry.iso;
    }
    return result;
  },

  listEmailAuditLogs(
    rawCenterCode: string,
    limit: number = 50
  ): AdminEmailAuditLogRecord[] {
    const db = getDb();
    const centerCode = String(rawCenterCode || "").trim().toUpperCase();
    if (!centerCode) return [];
    const safeLimit = Math.max(1, Math.min(200, Math.floor(Number(limit) || 50)));
    return db
      .prepare(`
        SELECT * FROM admin_email_audit_logs
        WHERE centerCode = ?
        ORDER BY id DESC
        LIMIT ?
      `)
      .all(centerCode, safeLimit) as AdminEmailAuditLogRecord[];
  },
};

export interface ClassroomSessionLogRecord {
  id?: number;
  classId: string;
  sessionNumber: number;
  sessionId?: string;
  studentId: string;
  attendanceStatus: "PRESENT" | "LATE" | "ABSENT";
  stars: number;
  medals: number;
  praiseCountsJson: string;
  issueCountsJson: string;
  teacherQuickNote: string;
  appliedToCommentAt?: string | null;
  appliedContentHash?: string | null;
  rowVer?: number;
  createdAt?: string;
  updatedAt?: string;
}

export interface ClassroomSessionLogUpsertInput {
  classId: string;
  sessionNumber: number;
  sessionId?: string;
  studentId: string;
  attendanceStatus?: "PRESENT" | "LATE" | "ABSENT";
  stars?: number;
  medals?: number;
  praiseCountsJson?: string;
  issueCountsJson?: string;
  teacherQuickNote?: string;
  appliedToCommentAt?: string | null;
  expectedRowVer?: number | null;
}

function clampClassroomInt(val: unknown, min: number, max: number, fallback = 0): number {
  const n = Math.floor(Number(val));
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, n));
}

function normalizeClassroomAttendance(raw: unknown): "PRESENT" | "LATE" | "ABSENT" {
  const upper = String(raw || "PRESENT").trim().toUpperCase();
  if (upper === "ABSENT" || upper === "LATE") return upper;
  return "PRESENT";
}

function sanitizeClassroomCountsJson(raw: unknown): string {
  if (typeof raw === "string") {
    try {
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        const clean: Record<string, number> = {};
        for (const [k, v] of Object.entries(parsed)) {
          const safeKey = String(k || "").trim();
          if (!safeKey) continue;
          const cnt = clampClassroomInt(v, 0, 99, 0);
          if (cnt > 0) clean[safeKey] = cnt;
        }
        return JSON.stringify(clean);
      }
    } catch {
      return "{}";
    }
  } else if (raw && typeof raw === "object" && !Array.isArray(raw)) {
    const clean: Record<string, number> = {};
    for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
      const safeKey = String(k || "").trim();
      if (!safeKey) continue;
      const cnt = clampClassroomInt(v, 0, 99, 0);
      if (cnt > 0) clean[safeKey] = cnt;
    }
    return JSON.stringify(clean);
  }
  return "{}";
}

export const classroomSessionLogRepo = {
  findOne(
    rawClassId: string,
    rawSessionNumber: number,
    rawStudentId: string
  ): ClassroomSessionLogRecord | undefined {
    const classId = String(rawClassId || "").trim().toUpperCase();
    const sessionNumber = clampClassroomInt(rawSessionNumber, 1, 14, 0);
    const studentId = String(rawStudentId || "").trim();
    if (!classId || !sessionNumber || !studentId) return undefined;
    const db = getDb();
    return db
      .prepare(
        `SELECT * FROM classroom_session_logs WHERE classId = ? AND sessionNumber = ? AND studentId = ?`
      )
      .get(classId, sessionNumber, studentId) as ClassroomSessionLogRecord | undefined;
  },

  findBySession(rawClassId: string, rawSessionNumber: number): ClassroomSessionLogRecord[] {
    const classId = String(rawClassId || "").trim().toUpperCase();
    const sessionNumber = clampClassroomInt(rawSessionNumber, 1, 14, 0);
    if (!classId || !sessionNumber) return [];
    const db = getDb();
    return db
      .prepare(
        `SELECT * FROM classroom_session_logs WHERE classId = ? AND sessionNumber = ? ORDER BY id ASC`
      )
      .all(classId, sessionNumber) as ClassroomSessionLogRecord[];
  },

  findByClassAllSessions(rawClassId: string): ClassroomSessionLogRecord[] {
    const classId = String(rawClassId || "").trim().toUpperCase();
    if (!classId) return [];
    const db = getDb();
    return db
      .prepare(
        `SELECT * FROM classroom_session_logs
         WHERE classId = ? AND sessionNumber BETWEEN 1 AND 14
         ORDER BY sessionNumber ASC, id ASC`
      )
      .all(classId) as ClassroomSessionLogRecord[];
  },

  upsertBatch(items: ClassroomSessionLogUpsertInput[]): Array<{
    studentId: string;
    staleIgnored: boolean;
    record: ClassroomSessionLogRecord;
  }> {
    const db = getDb();
    const runTx = () => {
      const results: Array<{
        studentId: string;
        staleIgnored: boolean;
        record: ClassroomSessionLogRecord;
      }> = [];

      const selectStmt = db.prepare(
        `SELECT * FROM classroom_session_logs WHERE classId = ? AND sessionNumber = ? AND studentId = ?`
      );
      const upsertStmt = db.prepare(`
        INSERT INTO classroom_session_logs (
          classId, sessionNumber, sessionId, studentId,
          attendanceStatus, stars, medals, praiseCountsJson, issueCountsJson,
          teacherQuickNote, appliedToCommentAt, rowVer, updatedAt
        )
        VALUES (
          @classId, @sessionNumber, @sessionId, @studentId,
          @attendanceStatus, @stars, @medals, @praiseCountsJson, @issueCountsJson,
          @teacherQuickNote, @appliedToCommentAt, @rowVer, datetime('now', 'localtime')
        )
        ON CONFLICT(classId, sessionNumber, studentId) DO UPDATE SET
          sessionId = CASE WHEN TRIM(excluded.sessionId) <> '' THEN excluded.sessionId ELSE classroom_session_logs.sessionId END,
          attendanceStatus = excluded.attendanceStatus,
          stars = excluded.stars,
          medals = excluded.medals,
          praiseCountsJson = excluded.praiseCountsJson,
          issueCountsJson = excluded.issueCountsJson,
          teacherQuickNote = excluded.teacherQuickNote,
          appliedToCommentAt = COALESCE(excluded.appliedToCommentAt, classroom_session_logs.appliedToCommentAt),
          rowVer = excluded.rowVer,
          updatedAt = datetime('now', 'localtime')
      `);

      for (const rawItem of items || []) {
        const classId = String(rawItem?.classId || "").trim().toUpperCase();
        const sessionNumber = clampClassroomInt(rawItem?.sessionNumber, 1, 14, 0);
        const studentId = String(rawItem?.studentId || "").trim();
        if (!classId || !sessionNumber || !studentId) {
          throw new Error("[classroomSessionLogRepo] Thiếu classId, sessionNumber (1..14) hoặc studentId.");
        }

        const existing = selectStmt.get(classId, sessionNumber, studentId) as
          | ClassroomSessionLogRecord
          | undefined;

        const expectedRowVer =
          rawItem.expectedRowVer !== undefined &&
          rawItem.expectedRowVer !== null &&
          Number.isFinite(Number(rawItem.expectedRowVer))
            ? Number(rawItem.expectedRowVer)
            : null;

        if (existing && expectedRowVer !== null && expectedRowVer !== Number(existing.rowVer || 1)) {
          results.push({
            studentId,
            staleIgnored: true,
            record: existing,
          });
          continue;
        }

        const nextRowVer = existing ? Number(existing.rowVer || 1) + 1 : 1;
        const sessionId = String(rawItem.sessionId ?? existing?.sessionId ?? "").trim();
        const attendanceStatus =
          rawItem.attendanceStatus !== undefined
            ? normalizeClassroomAttendance(rawItem.attendanceStatus)
            : normalizeClassroomAttendance(existing?.attendanceStatus);
        const stars =
          rawItem.stars !== undefined
            ? clampClassroomInt(rawItem.stars, 0, 999, 0)
            : clampClassroomInt(existing?.stars, 0, 999, 0);
        const medals =
          rawItem.medals !== undefined
            ? clampClassroomInt(rawItem.medals, 0, 999, 0)
            : clampClassroomInt(existing?.medals, 0, 999, 0);
        const praiseCountsJson =
          rawItem.praiseCountsJson !== undefined
            ? sanitizeClassroomCountsJson(rawItem.praiseCountsJson)
            : sanitizeClassroomCountsJson(existing?.praiseCountsJson);
        const issueCountsJson =
          rawItem.issueCountsJson !== undefined
            ? sanitizeClassroomCountsJson(rawItem.issueCountsJson)
            : sanitizeClassroomCountsJson(existing?.issueCountsJson);
        const teacherQuickNote =
          rawItem.teacherQuickNote !== undefined
            ? String(rawItem.teacherQuickNote ?? "").slice(0, 1000)
            : String(existing?.teacherQuickNote ?? "");
        const appliedToCommentAt =
          rawItem.appliedToCommentAt !== undefined
            ? rawItem.appliedToCommentAt
            : existing?.appliedToCommentAt ?? null;

        upsertStmt.run({
          classId,
          sessionNumber,
          sessionId,
          studentId,
          attendanceStatus,
          stars,
          medals,
          praiseCountsJson,
          issueCountsJson,
          teacherQuickNote,
          appliedToCommentAt,
          rowVer: nextRowVer,
        });

        const updated = selectStmt.get(classId, sessionNumber, studentId) as ClassroomSessionLogRecord;
        results.push({
          studentId,
          staleIgnored: false,
          record: updated,
        });
      }

      return results;
    };

    if (typeof (db as any).transaction === "function") {
      return (db as any).transaction(runTx)();
    }
    return runTx();
  },
};

export interface DemoDayStudentOverride {
  slideUrl?: string;
  slideRelPath?: string;
  productRelPath?: string;
  productLiveUrl?: string;
  customTitle?: string;
  excluded?: boolean;
}

export interface DemoDaySessionRecord {
  classId: string;
  orderJson: string;
  currentStudentId: string;
  completedStudentIdsJson: string;
  overridesJson: string;
  rowVer: number;
  createdAt?: string;
  updatedAt?: string;
}

export interface DemoDayUpsertInput {
  classId: string;
  order?: string[];
  currentStudentId?: string;
  completedStudentIds?: string[];
  overrides?: Record<string, DemoDayStudentOverride>;
  expectedRowVer?: number;
}

function sanitizeDemoHttpUrl(raw: unknown): string | undefined {
  const cleaned = String(raw ?? "").replace(/[\x00-\x1F\x7F]/g, "").trim().slice(0, 1000);
  if (!cleaned) return undefined;
  try {
    const parsed = new URL(cleaned);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return undefined;
    return parsed.toString();
  } catch {
    return undefined;
  }
}

function sanitizeDemoRelPath(raw: unknown): string | undefined {
  const str = String(raw ?? "");
  if (!str || str.includes("\0")) return undefined;
  const norm = str.replace(/\\/g, "/").replace(/^\/+/, "").trim().slice(0, 400);
  if (!norm || /^[a-z]:/i.test(norm)) return undefined;
  const segs = norm.split("/").filter(Boolean);
  if (segs.length === 0 || segs.some((s) => s === "." || s === "..")) return undefined;
  return segs.join("/");
}

function sanitizeDemoStringIdList(raw: unknown, maxItems = 200): string[] {
  let list: unknown[] = [];
  if (typeof raw === "string") {
    try {
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed)) list = parsed;
    } catch {
      return [];
    }
  } else if (Array.isArray(raw)) {
    list = raw;
  }
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of list) {
    const id = String(item ?? "").replace(/[\x00-\x1F]/g, "").trim().slice(0, 120);
    if (!id || seen.has(id)) continue;
    seen.add(id);
    out.push(id);
    if (out.length >= maxItems) break;
  }
  return out;
}

function sanitizeDemoOverridesObject(raw: unknown): Record<string, DemoDayStudentOverride> {
  let source: unknown = raw;
  if (typeof raw === "string") {
    try {
      source = JSON.parse(raw);
    } catch {
      return {};
    }
  }
  if (!source || typeof source !== "object" || Array.isArray(source)) return {};
  const clean: Record<string, DemoDayStudentOverride> = {};
  for (const [rawStuId, rawVal] of Object.entries(source as Record<string, unknown>)) {
    const stuId = String(rawStuId || "").replace(/[\x00-\x1F]/g, "").trim().slice(0, 120);
    if (!stuId || !rawVal || typeof rawVal !== "object" || Array.isArray(rawVal)) continue;
    const obj = rawVal as Record<string, unknown>;
    const entry: DemoDayStudentOverride = {};
    const slideUrl = sanitizeDemoHttpUrl(obj.slideUrl);
    if (slideUrl) entry.slideUrl = slideUrl;
    const slideRelPath = sanitizeDemoRelPath(obj.slideRelPath);
    if (slideRelPath) entry.slideRelPath = slideRelPath;
    const productRelPath = sanitizeDemoRelPath(obj.productRelPath);
    if (productRelPath) entry.productRelPath = productRelPath;
    const productLiveUrl = sanitizeDemoHttpUrl(obj.productLiveUrl);
    if (productLiveUrl) entry.productLiveUrl = productLiveUrl;
    const customTitle = String(obj.customTitle ?? "")
      .replace(/[\x00-\x1F]/g, "")
      .replace(/\s+/g, " ")
      .trim()
      .slice(0, 120);
    if (customTitle) entry.customTitle = customTitle;
    if (obj.excluded === true) entry.excluded = true;
    if (Object.keys(entry).length > 0) {
      clean[stuId] = entry;
    }
  }
  return clean;
}

export const demoDayRepo = {
  findByClass(rawClassId: string): DemoDaySessionRecord | undefined {
    const classId = String(rawClassId || "").trim().toUpperCase();
    if (!classId) return undefined;
    const db = getDb();
    return db
      .prepare(`SELECT * FROM demo_day_sessions WHERE classId = ?`)
      .get(classId) as DemoDaySessionRecord | undefined;
  },

  upsert(input: DemoDayUpsertInput): {
    staleIgnored: boolean;
    record: DemoDaySessionRecord;
  } {
    const classId = String(input?.classId || "").trim().toUpperCase();
    if (!classId) {
      throw new Error("[demoDayRepo] Thiếu classId.");
    }
    const db = getDb();
    const runTx = () => {
      const selectStmt = db.prepare(`SELECT * FROM demo_day_sessions WHERE classId = ?`);
      const existing = selectStmt.get(classId) as DemoDaySessionRecord | undefined;
      let expectedRowVer: number | undefined;
      if (
        Object.prototype.hasOwnProperty.call(input, "expectedRowVer") &&
        input.expectedRowVer !== undefined
      ) {
        if (
          typeof input.expectedRowVer !== "number" ||
          !Number.isSafeInteger(input.expectedRowVer) ||
          input.expectedRowVer < 1
        ) {
          throw new Error("[demoDayRepo] expectedRowVer phải là số nguyên dương (>= 1).");
        }
        expectedRowVer = input.expectedRowVer;
      }

      if (existing && expectedRowVer !== undefined && expectedRowVer !== Number(existing.rowVer || 1)) {
        return { staleIgnored: true, record: existing };
      }

      const nextRowVer = existing ? Number(existing.rowVer || 1) + 1 : 1;
      const orderJson = JSON.stringify(
        input.order !== undefined
          ? sanitizeDemoStringIdList(input.order)
          : sanitizeDemoStringIdList(existing?.orderJson)
      );
      const currentStudentId =
        input.currentStudentId !== undefined
          ? String(input.currentStudentId || "").replace(/[\x00-\x1F]/g, "").trim().slice(0, 120)
          : String(existing?.currentStudentId || "");
      const completedStudentIdsJson = JSON.stringify(
        input.completedStudentIds !== undefined
          ? sanitizeDemoStringIdList(input.completedStudentIds)
          : sanitizeDemoStringIdList(existing?.completedStudentIdsJson)
      );
      const overridesJson = JSON.stringify(
        input.overrides !== undefined
          ? sanitizeDemoOverridesObject(input.overrides)
          : sanitizeDemoOverridesObject(existing?.overridesJson)
      );

      db.prepare(`
        INSERT INTO demo_day_sessions (
          classId, orderJson, currentStudentId, completedStudentIdsJson, overridesJson, rowVer, updatedAt
        )
        VALUES (?, ?, ?, ?, ?, ?, datetime('now', 'localtime'))
        ON CONFLICT(classId) DO UPDATE SET
          orderJson = excluded.orderJson,
          currentStudentId = excluded.currentStudentId,
          completedStudentIdsJson = excluded.completedStudentIdsJson,
          overridesJson = excluded.overridesJson,
          rowVer = excluded.rowVer,
          updatedAt = datetime('now', 'localtime')
      `).run(
        classId,
        orderJson,
        currentStudentId,
        completedStudentIdsJson,
        overridesJson,
        nextRowVer
      );

      const updated = selectStmt.get(classId) as DemoDaySessionRecord;
      return { staleIgnored: false, record: updated };
    };

    if (typeof (db as any).transaction === "function") {
      return (db as any).transaction(runTx)();
    }
    return runTx();
  },

  /**
   * Automatically unpins stale local GameMaker file overrides (`.yyz` / `.yyp`) or an
   * outdated GX.games URL override for a student in `demo_day_sessions` after a fresh
   * GX.games deployment succeeds, while strictly preserving `slideUrl`, `slideRelPath`,
   * `customTitle`, `excluded`, presentation order, and all other students' overrides.
   */
  clearStaleGameMakerFileOverride(
    rawClassId: string,
    rawStudentId: string,
    newLiveGxUrl?: string
  ): boolean {
    const classId = String(rawClassId || "").trim().toUpperCase();
    const studentId = String(rawStudentId || "").replace(/[\x00-\x1F]/g, "").trim().slice(0, 120);
    if (!classId || !studentId) return false;

    const normNewUrl = String(newLiveGxUrl || "").trim().replace(/\/+$/, "").toLowerCase();
    const isGxGamesUrl = (rawUrl: string): boolean => {
      try {
        const parsed = new URL(rawUrl);
        if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return false;
        const host = parsed.hostname.toLowerCase().replace(/^www\./, "");
        return host === "gx.games" && /^\/games\/[^/]+/i.test(parsed.pathname);
      } catch {
        return false;
      }
    };

    const db = getDb();
    const runTx = (): boolean => {
      const existing = db
        .prepare(`SELECT overridesJson, rowVer FROM demo_day_sessions WHERE classId = ?`)
        .get(classId) as { overridesJson?: string; rowVer?: number } | undefined;
      if (!existing) return false;

      const overrides = sanitizeDemoOverridesObject(existing.overridesJson);
      const entry = overrides[studentId];
      if (!entry) return false;

      let changed = false;
      if (entry.productRelPath && /\.(yyz|yyp)$/i.test(entry.productRelPath)) {
        delete entry.productRelPath;
        changed = true;
      }
      if (entry.productLiveUrl && isGxGamesUrl(entry.productLiveUrl)) {
        const normOldUrl = entry.productLiveUrl.trim().replace(/\/+$/, "").toLowerCase();
        if (normNewUrl && normOldUrl !== normNewUrl) {
          delete entry.productLiveUrl;
          changed = true;
        }
      }

      if (!changed) return false;

      if (Object.keys(entry).length === 0) {
        delete overrides[studentId];
      } else {
        overrides[studentId] = entry;
      }

      const nextRowVer = Number(existing.rowVer || 1) + 1;
      db.prepare(`
        UPDATE demo_day_sessions
        SET overridesJson = ?, rowVer = ?, updatedAt = datetime('now', 'localtime')
        WHERE classId = ?
      `).run(JSON.stringify(overrides), nextRowVer, classId);

      return true;
    };

    if (typeof (db as any).transaction === "function") {
      return (db as any).transaction(runTx)();
    }
    return runTx();
  },
};

// ==========================================
// GOOGLE FORM REPOSITORY (Đợt 3A / 3B)
// ==========================================

export interface GoogleFormProfileRecord {
  id: number;
  profileKey: string;
  label: string;
  formId: string;
  formUrl: string;
  configVersion: number;
  studentNameQuestion: string;
  classCodeQuestion: string;
  campusAutoMapJson: string;
  isActive: number;
  createdAt: string;
  updatedAt: string;
}

export interface GoogleFormMappingRecord {
  id: number;
  profileId: number;
  configVersion: number;
  question: string;
  fieldType: GoogleFormFieldType;
  value: string;
  sortOrder: number;
  createdAt: string;
  updatedAt: string;
}

export interface GoogleFormRequestKeyRecord {
  requestKeySha256: string;
  executionMode: GoogleFormExecutionMode;
  payloadHash: string;
  batchId: string;
  expiresAt: string;
  createdAt: string;
}

export interface GoogleFormBatchRecord {
  batchId: string;
  profileId: number;
  formId: string;
  formUrl: string;
  configVersion: number;
  periodKey: string;
  executionMode: GoogleFormExecutionMode;
  approvedSnapshotHash: string;
  approvedPayloadJson: string;
  status: GoogleFormBatchStatus;
  totalRows: number;
  completedRows: number;
  startedAt: string | null;
  finishedAt: string | null;
  ownerId?: string | null;
  ownerPid?: number | null;
  leaseExpiresAt?: string | null;
  heartbeatAt?: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface GoogleFormSubmissionRecord {
  id: number;
  submissionUuid: string;
  batchId: string;
  executionMode: GoogleFormExecutionMode;
  formId: string;
  periodKey: string;
  actualClassId: string;
  actualClassCode: string;
  obligationClassId: string;
  lmsStudentId: string;
  studentName: string;
  status: GoogleFormSubmissionStatus;
  httpStatus: number | null;
  confirmationMatched: number;
  message: string;
  screenshotPath: string | null;
  hiddenAt: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface GoogleFormSaveProfileInput {
  id?: number;
  profileKey?: string;
  label?: string;
  formId?: string;
  formUrl?: string;
  studentNameQuestion?: string;
  classCodeQuestion?: string;
  campusAutoMapJson?: string;
  campusAutoMap?: Record<string, string>;
  isActive?: boolean;
  /** Default `true`: copies active mappings from previous configVersion into new version on bump while keeping old version rows immutable. */
  carryForwardMappings?: boolean;
}

export interface GoogleFormClaimRequestKeyInput {
  requestKeySha256: string;
  executionMode: GoogleFormExecutionMode;
  payloadHash: string;
  batchId: string;
  ttlHours?: number;
}

export type GoogleFormClaimRequestKeyResult =
  | {
      status: "CREATED";
      batchId: string;
      record: GoogleFormRequestKeyRecord;
    }
  | {
      status: "REPLAY_SAME_PAYLOAD";
      existingBatchId: string;
      record: GoogleFormRequestKeyRecord;
    }
  | {
      status: "CONFLICT_DIFFERENT_PAYLOAD";
      existingBatchId: string;
      existingExecutionMode: GoogleFormExecutionMode;
      record: GoogleFormRequestKeyRecord;
    };

export interface GoogleFormCreateBatchRowInput {
  submissionUuid?: string;
  actualClassId: string;
  actualClassCode: string;
  obligationClassId: string;
  lmsStudentId: string;
  studentName: string;
}

export interface GoogleFormCreateBatchInput {
  batch: {
    batchId?: string;
    profileId: number;
    formId: string;
    formUrl: string;
    configVersion: number;
    periodKey: string;
    executionMode: GoogleFormExecutionMode;
    approvedSnapshotHash: string;
    approvedPayloadJson: string;
    status?: GoogleFormBatchStatus;
  };
  rows: GoogleFormCreateBatchRowInput[];
  obligationResolutions?: GoogleFormObligationResolution[];
  requestKey?: {
    requestKeySha256: string;
    payloadHash: string;
    ttlHours?: number;
  };
}

export type GoogleFormCreateBatchResult =
  | {
      ok: true;
      idempotencyStatus: "CREATED" | "REPLAY_SAME_PAYLOAD";
      batch: GoogleFormBatchRecord;
      submissions: GoogleFormSubmissionRecord[];
    }
  | {
      ok: false;
      code:
        | "INVALID_INPUT"
        | "CONFLICT_DIFFERENT_PAYLOAD"
        | "DUPLICATE_OBLIGATION_IN_BATCH"
        | "DUPLICATE_LOCKED_SUBMISSION"
        | "UNRESOLVED_CROSS_CLASS_CONFLICT";
      httpStatus: 400 | 409;
      error: string;
      existingBatchId?: string;
      conflicts?: GoogleFormOverlapConflict[];
    };

export type GoogleFormTransitionSubmittingResult =
  | {
      ok: true;
      record: GoogleFormSubmissionRecord;
    }
  | {
      ok: false;
      code: "NOT_FOUND" | "INVALID_STATE_TRANSITION" | "DUPLICATE_LOCKED_SUBMISSION";
      error: string;
      existingLocked?: GoogleFormSubmissionRecord;
    };

export interface GoogleFormFinalizeSubmissionInput {
  submissionUuid: string;
  status: Exclude<GoogleFormSubmissionStatus, "PENDING" | "SUBMITTING">;
  httpStatus?: number | null;
  confirmationMatched?: boolean;
  message?: string;
  screenshotPath?: string | null;
}

export interface GoogleFormListSubmissionsOptions {
  includeHidden?: boolean;
  limit?: number;
  batchId?: string;
  formId?: string;
  periodKey?: string;
  executionMode?: GoogleFormExecutionMode;
  status?: GoogleFormSubmissionStatus;
  order?: "asc" | "desc";
}

export interface GoogleFormListBatchesOptions {
  limit?: number;
  formId?: string;
  periodKey?: string;
  executionMode?: GoogleFormExecutionMode;
}

function sanitizeGoogleFormText(raw: unknown, maxLen = 1000): string {
  const cleaned = String(raw ?? "")
    .normalize("NFC")
    .replace(/[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]/g, "")
    .trim();
  const redacted = redactSecrets(cleaned);
  return redacted.length > maxLen ? redacted.slice(0, maxLen) : redacted;
}

function parseAndCanonicalizeCampusAutoMap(
  rawJson?: string,
  rawObj?: Record<string, string>
): { map: Record<string, string>; json: string } {
  let source: unknown = rawObj;
  if (source === undefined && rawJson !== undefined) {
    try {
      source = JSON.parse(rawJson);
    } catch {
      throw new Error("[googleFormRepo] campusAutoMapJson không phải JSON hợp lệ.");
    }
  }
  if (!source || typeof source !== "object" || Array.isArray(source)) {
    throw new Error("[googleFormRepo] campusAutoMap phải là JSON object ánh xạ mã cơ sở -> tên cơ sở.");
  }
  const entries: Array<[string, string]> = [];
  for (const [k, v] of Object.entries(source as Record<string, unknown>)) {
    const key = sanitizeGoogleFormText(k, 40).toUpperCase();
    const val = sanitizeGoogleFormText(v, 240);
    if (!key) continue;
    if (!val) {
      throw new Error(`[googleFormRepo] Giá trị cơ sở cho mã '${key}' không được để trống.`);
    }
    entries.push([key, val]);
  }
  entries.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
  const map: Record<string, string> = {};
  for (const [k, v] of entries) {
    map[k] = v;
  }
  return { map, json: JSON.stringify(map) };
}

function safeParseCampusAutoMap(rawJson: string): Record<string, string> {
  try {
    return parseAndCanonicalizeCampusAutoMap(rawJson).map;
  } catch {
    return {};
  }
}

function clampGoogleFormTtlHours(raw?: number): number {
  if (typeof raw !== "number" || !Number.isFinite(raw)) return 24;
  return Math.min(168, Math.max(1, Math.trunc(raw)));
}

function isSqliteUniqueConstraintError(err: unknown): boolean {
  const code = String((err as { code?: unknown })?.code ?? "");
  const msg = String((err as { message?: unknown })?.message ?? "");
  return (
    code === "SQLITE_CONSTRAINT_UNIQUE" ||
    code === "SQLITE_CONSTRAINT_PRIMARYKEY" ||
    (code.startsWith("SQLITE_CONSTRAINT") && /UNIQUE constraint failed/i.test(msg)) ||
    /uq_google_form_sub_active_lock/i.test(msg)
  );
}

function parsePositiveGoogleFormIntId(raw: number | string | undefined): number | null {
  if (typeof raw === "number") {
    return Number.isInteger(raw) && Number.isSafeInteger(raw) && raw >= 1 ? raw : null;
  }
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (!/^\d+$/.test(trimmed)) return null;
    const parsed = Number(trimmed);
    return Number.isInteger(parsed) && Number.isSafeInteger(parsed) && parsed >= 1 ? parsed : null;
  }
  return null;
}

/**
 * Returns true if a `google_form_request_keys` row is expired OR points to a `CANCELLED`
 * batch with `0` active/started/completed rows (`PENDING`, `SUBMITTING`, `SUCCESS`,
 * `UNKNOWN`, `SIMULATED`, `DRY_RUN_OK`).
 */
function isStaleOrCancelledUnstartedRequestKey(
  db: Database.Database,
  record: GoogleFormRequestKeyRecord,
  nowMs: number
): boolean {
  const expMs = Date.parse(record.expiresAt);
  if (!Number.isFinite(expMs) || expMs <= nowMs) {
    return true;
  }
  const batchRow = db
    .prepare(`SELECT status FROM google_form_batches WHERE batchId = ? LIMIT 1`)
    .get(record.batchId) as { status?: string } | undefined;
  if (batchRow && batchRow.status === "CANCELLED") {
    const protectedRow = db
      .prepare(
        `SELECT COUNT(*) AS cnt FROM google_form_submissions
         WHERE batchId = ?
           AND status IN ('PENDING', 'SUBMITTING', 'SUCCESS', 'UNKNOWN', 'SIMULATED', 'DRY_RUN_OK')`
      )
      .get(record.batchId) as { cnt?: number } | undefined;
    if (Number(protectedRow?.cnt ?? 0) === 0) {
      return true;
    }
  }
  return false;
}

export function toGoogleFormProfileDto(record: GoogleFormProfileRecord): GoogleFormProfileDto {
  return {
    id: Number(record.id),
    profileKey: record.profileKey,
    label: record.label,
    formId: record.formId,
    formUrl: record.formUrl,
    configVersion: Number(record.configVersion),
    studentNameQuestion: record.studentNameQuestion,
    classCodeQuestion: record.classCodeQuestion,
    campusAutoMap: safeParseCampusAutoMap(record.campusAutoMapJson),
    campusAutoMapJson: record.campusAutoMapJson,
    isActive: Number(record.isActive) === 1,
    createdAt: record.createdAt,
    updatedAt: record.updatedAt,
  };
}

export function toGoogleFormMappingDto(record: GoogleFormMappingRecord): GoogleFormMappingDto {
  return {
    id: Number(record.id),
    profileId: Number(record.profileId),
    configVersion: Number(record.configVersion),
    question: record.question,
    fieldType: record.fieldType,
    value: record.value,
    sortOrder: Number(record.sortOrder),
    createdAt: record.createdAt,
    updatedAt: record.updatedAt,
  };
}

export function toGoogleFormBatchDto(record: GoogleFormBatchRecord): GoogleFormBatchDto {
  return {
    batchId: record.batchId,
    profileId: Number(record.profileId),
    formId: record.formId,
    formUrl: record.formUrl,
    configVersion: Number(record.configVersion),
    periodKey: record.periodKey,
    executionMode: record.executionMode,
    approvedSnapshotHash: record.approvedSnapshotHash,
    approvedPayloadJson: record.approvedPayloadJson,
    status: record.status,
    totalRows: Number(record.totalRows),
    completedRows: Number(record.completedRows),
    startedAt: record.startedAt ?? null,
    finishedAt: record.finishedAt ?? null,
    createdAt: record.createdAt,
    updatedAt: record.updatedAt,
  };
}

export function toGoogleFormSubmissionDto(
  record: GoogleFormSubmissionRecord
): GoogleFormSubmissionDto {
  return {
    id: Number(record.id),
    submissionUuid: record.submissionUuid,
    batchId: record.batchId,
    executionMode: record.executionMode,
    formId: record.formId,
    periodKey: record.periodKey,
    actualClassId: record.actualClassId,
    actualClassCode: record.actualClassCode,
    obligationClassId: record.obligationClassId,
    lmsStudentId: record.lmsStudentId,
    studentName: record.studentName,
    status: record.status,
    httpStatus: record.httpStatus === null || record.httpStatus === undefined ? null : Number(record.httpStatus),
    confirmationMatched: Number(record.confirmationMatched) === 1,
    message: record.message,
    screenshotPath: record.screenshotPath ?? null,
    hiddenAt: record.hiddenAt ?? null,
    createdAt: record.createdAt,
    updatedAt: record.updatedAt,
  };
}

const FINALIZABLE_GOOGLE_FORM_STATUSES = new Set<
  Exclude<GoogleFormSubmissionStatus, "PENDING" | "SUBMITTING">
>(["SUCCESS", "FAILED", "UNKNOWN", "CANCELLED_NOT_STARTED", "SIMULATED", "DRY_RUN_OK"]);

export function computeGoogleFormBatchStatusFromRows(
  submissions: Array<{ status: GoogleFormSubmissionStatus }>
): GoogleFormBatchStatus {
  if (submissions.length === 0) return "COMPLETED";
  let ok = 0;
  let failed = 0;
  let unknown = 0;
  let cancelled = 0;
  for (const s of submissions) {
    if (s.status === "SUCCESS" || s.status === "DRY_RUN_OK" || s.status === "SIMULATED") {
      ok += 1;
    } else if (s.status === "FAILED") {
      failed += 1;
    } else if (s.status === "UNKNOWN") {
      unknown += 1;
    } else if (s.status === "CANCELLED_NOT_STARTED") {
      cancelled += 1;
    }
  }
  if (ok === submissions.length) return "COMPLETED";
  if (cancelled > 0 && ok === 0 && failed === 0 && unknown === 0) return "CANCELLED";
  if (failed === submissions.length) return "FAILED";
  return "PARTIAL";
}

function isProcessPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  if (pid === process.pid) return true;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err: any) {
    if (err && (err.code === "EPERM" || err.code === "EACCES")) {
      return true;
    }
    return false;
  }
}

export function isGoogleFormBatchLeaseActive(
  batch: Pick<GoogleFormBatchRecord, "ownerId" | "ownerPid" | "leaseExpiresAt"> | undefined | null,
  nowMs = Date.now()
): boolean {
  if (!batch) return false;
  const leaseStr = typeof batch.leaseExpiresAt === "string" ? batch.leaseExpiresAt.trim() : "";
  if (!leaseStr) return false;
  const leaseMs = Date.parse(leaseStr);
  if (!Number.isFinite(leaseMs) || leaseMs <= nowMs) {
    return false;
  }
  const rawPid = batch.ownerPid;
  if (rawPid === null || rawPid === undefined) {
    return true;
  }
  const pidNum = Number(rawPid);
  if (!Number.isInteger(pidNum) || pidNum <= 0) {
    return false;
  }
  return isProcessPidAlive(pidNum);
}

export const googleFormRepo = {
  // ------------------------------------------
  // Profiles & Mappings
  // ------------------------------------------

  getActiveProfile(profileKey?: string): GoogleFormProfileRecord | undefined {
    const db = getDb();
    const cleanKey = typeof profileKey === "string" ? profileKey.trim() : "";
    if (cleanKey) {
      return db
        .prepare(`SELECT * FROM google_form_profiles WHERE profileKey = ? LIMIT 1`)
        .get(cleanKey) as GoogleFormProfileRecord | undefined;
    }
    const active = db
      .prepare(
        `SELECT * FROM google_form_profiles
         WHERE isActive = 1
         ORDER BY CASE WHEN profileKey = 'default' THEN 0 ELSE 1 END, id ASC
         LIMIT 1`
      )
      .get() as GoogleFormProfileRecord | undefined;
    if (active) return active;
    return db
      .prepare(`SELECT * FROM google_form_profiles ORDER BY id ASC LIMIT 1`)
      .get() as GoogleFormProfileRecord | undefined;
  },

  getProfileById(profileId: number): GoogleFormProfileRecord | undefined {
    if (!Number.isInteger(profileId) || profileId < 1) return undefined;
    const db = getDb();
    return db
      .prepare(`SELECT * FROM google_form_profiles WHERE id = ? LIMIT 1`)
      .get(profileId) as GoogleFormProfileRecord | undefined;
  },

  listProfiles(): GoogleFormProfileRecord[] {
    const db = getDb();
    return db
      .prepare(
        `SELECT * FROM google_form_profiles
         ORDER BY isActive DESC, CASE WHEN profileKey = 'default' THEN 0 ELSE 1 END, id ASC`
      )
      .all() as GoogleFormProfileRecord[];
  },

  setActiveProfile(profileId: number): GoogleFormProfileRecord {
    const cleanId = parsePositiveGoogleFormIntId(profileId);
    if (cleanId === null) {
      throw new Error("[googleFormRepo.setActiveProfile] profileId không hợp lệ.");
    }
    const db = getDb();
    return runImmediateTransaction(db, () => {
      const target = db
        .prepare(`SELECT * FROM google_form_profiles WHERE id = ? LIMIT 1`)
        .get(cleanId) as GoogleFormProfileRecord | undefined;
      if (!target) {
        throw new Error(
          `[googleFormRepo.setActiveProfile] Không tìm thấy hồ sơ biểu mẫu id=${cleanId}.`
        );
      }
      db.prepare(`UPDATE google_form_profiles SET isActive = 0`).run();
      db.prepare(
        `UPDATE google_form_profiles
         SET isActive = 1, updatedAt = datetime('now','localtime')
         WHERE id = ?`
      ).run(cleanId);
      return db
        .prepare(`SELECT * FROM google_form_profiles WHERE id = ? LIMIT 1`)
        .get(cleanId) as GoogleFormProfileRecord;
    });
  },

  createProfile(input: {
    label: string;
    profileKey?: string;
    setActive?: boolean;
  }): GoogleFormProfileRecord {
    const cleanLabel =
      sanitizeGoogleFormText(input.label, 160) || GOOGLE_FORM_DEFAULT_PROFILE_LABEL;
    const rawKey = sanitizeGoogleFormText(input.profileKey ?? "", 64)
      .replace(/[^A-Za-z0-9_-]/g, "_")
      .slice(0, 64);
    const profileKey =
      rawKey || `profile_${Date.now()}_${crypto.randomBytes(3).toString("hex")}`;
    const shouldActivate = input.setActive !== false;

    const db = getDb();
    return runImmediateTransaction(db, () => {
      const dup = db
        .prepare(`SELECT id FROM google_form_profiles WHERE profileKey = ? LIMIT 1`)
        .get(profileKey) as { id?: number } | undefined;
      if (dup) {
        throw new Error(
          `[googleFormRepo.createProfile] Mã hồ sơ '${profileKey}' đã tồn tại.`
        );
      }
      if (shouldActivate) {
        db.prepare(`UPDATE google_form_profiles SET isActive = 0`).run();
      }
      const res = db
        .prepare(`
          INSERT INTO google_form_profiles (
            profileKey, label, formId, formUrl, configVersion,
            studentNameQuestion, classCodeQuestion, campusAutoMapJson, isActive,
            createdAt, updatedAt
          )
          VALUES (?, ?, '', '', 1, ?, ?, ?, ?, datetime('now','localtime'), datetime('now','localtime'))
        `)
        .run(
          profileKey,
          cleanLabel,
          GOOGLE_FORM_DEFAULT_STUDENT_NAME_QUESTION,
          GOOGLE_FORM_DEFAULT_CLASS_CODE_QUESTION,
          GOOGLE_FORM_DEFAULT_CAMPUS_AUTO_MAP_JSON,
          shouldActivate ? 1 : 0
        );
      return db
        .prepare(`SELECT * FROM google_form_profiles WHERE id = ? LIMIT 1`)
        .get(Number(res.lastInsertRowid)) as GoogleFormProfileRecord;
    });
  },

  saveProfile(input: GoogleFormSaveProfileInput): {
    profile: GoogleFormProfileRecord;
    versionBumped: boolean;
  } {
    const db = getDb();
    return runImmediateTransaction(db, () => {
      let existing: GoogleFormProfileRecord | undefined;
      if (typeof input.id === "number" && Number.isInteger(input.id) && input.id >= 1) {
        existing = db
          .prepare(`SELECT * FROM google_form_profiles WHERE id = ? LIMIT 1`)
          .get(input.id) as GoogleFormProfileRecord | undefined;
        if (!existing) {
          throw new Error(
            `[googleFormRepo.saveProfile] Không tìm thấy hồ sơ biểu mẫu id=${input.id}.`
          );
        }
      }
      const profileKey =
        sanitizeGoogleFormText(input.profileKey ?? existing?.profileKey ?? GOOGLE_FORM_DEFAULT_PROFILE_KEY, 64) ||
        GOOGLE_FORM_DEFAULT_PROFILE_KEY;
      if (!existing) {
        existing = db
          .prepare(`SELECT * FROM google_form_profiles WHERE profileKey = ? LIMIT 1`)
          .get(profileKey) as GoogleFormProfileRecord | undefined;
      }

      const nextLabel =
        input.label !== undefined
          ? sanitizeGoogleFormText(input.label, 160) || GOOGLE_FORM_DEFAULT_PROFILE_LABEL
          : (existing?.label ?? GOOGLE_FORM_DEFAULT_PROFILE_LABEL);
      const nextFormId =
        input.formId !== undefined
          ? sanitizeGoogleFormText(input.formId, 200)
          : (existing?.formId ?? "");
      const nextFormUrl =
        input.formUrl !== undefined
          ? sanitizeGoogleFormText(input.formUrl, 500)
          : (existing?.formUrl ?? "");
      const nextStudentNameQuestion =
        input.studentNameQuestion !== undefined
          ? sanitizeGoogleFormText(input.studentNameQuestion, 240) ||
            GOOGLE_FORM_DEFAULT_STUDENT_NAME_QUESTION
          : (existing?.studentNameQuestion ?? GOOGLE_FORM_DEFAULT_STUDENT_NAME_QUESTION);
      const nextClassCodeQuestion =
        input.classCodeQuestion !== undefined
          ? sanitizeGoogleFormText(input.classCodeQuestion, 240) ||
            GOOGLE_FORM_DEFAULT_CLASS_CODE_QUESTION
          : (existing?.classCodeQuestion ?? GOOGLE_FORM_DEFAULT_CLASS_CODE_QUESTION);

      const nextCampusCanonical =
        input.campusAutoMap !== undefined || input.campusAutoMapJson !== undefined
          ? parseAndCanonicalizeCampusAutoMap(input.campusAutoMapJson, input.campusAutoMap).json
          : (existing?.campusAutoMapJson ?? GOOGLE_FORM_DEFAULT_CAMPUS_AUTO_MAP_JSON);

      const nextIsActive =
        input.isActive !== undefined
          ? input.isActive
            ? 1
            : 0
          : (existing?.isActive ?? 1);

      if (!existing) {
        const res = db
          .prepare(`
            INSERT INTO google_form_profiles (
              profileKey, label, formId, formUrl, configVersion,
              studentNameQuestion, classCodeQuestion, campusAutoMapJson, isActive,
              createdAt, updatedAt
            )
            VALUES (?, ?, ?, ?, 1, ?, ?, ?, ?, datetime('now','localtime'), datetime('now','localtime'))
          `)
          .run(
            profileKey,
            nextLabel,
            nextFormId,
            nextFormUrl,
            nextStudentNameQuestion,
            nextClassCodeQuestion,
            nextCampusCanonical,
            nextIsActive
          );
        const inserted = db
          .prepare(`SELECT * FROM google_form_profiles WHERE id = ?`)
          .get(Number(res.lastInsertRowid)) as GoogleFormProfileRecord;
        return { profile: inserted, versionBumped: false };
      }

      const prevCampusCanonical = (() => {
        try {
          return parseAndCanonicalizeCampusAutoMap(existing.campusAutoMapJson).json;
        } catch {
          return existing.campusAutoMapJson;
        }
      })();

      const versionBumped =
        nextFormUrl !== existing.formUrl ||
        nextFormId !== existing.formId ||
        nextStudentNameQuestion !== existing.studentNameQuestion ||
        nextClassCodeQuestion !== existing.classCodeQuestion ||
        nextCampusCanonical !== prevCampusCanonical;

      const prevVersion = Number(existing.configVersion || 1);
      const nextVersion = versionBumped ? prevVersion + 1 : prevVersion;

      db.prepare(`
        UPDATE google_form_profiles
        SET label = ?,
            formId = ?,
            formUrl = ?,
            configVersion = ?,
            studentNameQuestion = ?,
            classCodeQuestion = ?,
            campusAutoMapJson = ?,
            isActive = ?,
            updatedAt = datetime('now','localtime')
        WHERE id = ?
      `).run(
        nextLabel,
        nextFormId,
        nextFormUrl,
        nextVersion,
        nextStudentNameQuestion,
        nextClassCodeQuestion,
        nextCampusCanonical,
        nextIsActive,
        existing.id
      );

      if (versionBumped && input.carryForwardMappings !== false) {
        const prevMappings = db
          .prepare(
            `SELECT question, fieldType, value, sortOrder
             FROM google_form_mappings
             WHERE profileId = ? AND configVersion = ?
             ORDER BY sortOrder ASC, id ASC`
          )
          .all(existing.id, prevVersion) as Array<{
          question: string;
          fieldType: string;
          value: string;
          sortOrder: number;
        }>;
        const insertMapStmt = db.prepare(`
          INSERT INTO google_form_mappings (
            profileId, configVersion, question, fieldType, value, sortOrder,
            createdAt, updatedAt
          )
          VALUES (?, ?, ?, ?, ?, ?, datetime('now','localtime'), datetime('now','localtime'))
        `);
        for (const m of prevMappings) {
          insertMapStmt.run(
            existing.id,
            nextVersion,
            m.question,
            m.fieldType,
            m.value,
            Number(m.sortOrder || 0)
          );
        }
      }

      const updated = db
        .prepare(`SELECT * FROM google_form_profiles WHERE id = ?`)
        .get(existing.id) as GoogleFormProfileRecord;
      return { profile: updated, versionBumped };
    });
  },

  listMappings(profileId: number, configVersion?: number): GoogleFormMappingRecord[] {
    if (!Number.isInteger(profileId) || profileId < 1) return [];
    const db = getDb();
    let targetVersion = configVersion;
    if (targetVersion === undefined) {
      const profile = db
        .prepare(`SELECT configVersion FROM google_form_profiles WHERE id = ? LIMIT 1`)
        .get(profileId) as { configVersion?: number } | undefined;
      if (!profile) return [];
      targetVersion = Number(profile.configVersion || 1);
    }
    return db
      .prepare(
        `SELECT * FROM google_form_mappings
         WHERE profileId = ? AND configVersion = ?
         ORDER BY sortOrder ASC, id ASC`
      )
      .all(profileId, targetVersion) as GoogleFormMappingRecord[];
  },

  addMapping(input: {
    profileId: number;
    configVersion?: number;
    question: string;
    fieldType: GoogleFormFieldType;
    value: string;
    sortOrder?: number;
  }): GoogleFormMappingRecord {
    const profileId = Number(input.profileId);
    if (!Number.isInteger(profileId) || profileId < 1) {
      throw new Error("[googleFormRepo.addMapping] profileId không hợp lệ.");
    }
    const question = sanitizeGoogleFormText(input.question, 300);
    if (!question) {
      throw new Error("[googleFormRepo.addMapping] Tên câu hỏi (question) không được để trống.");
    }
    if (!isGoogleFormFieldType(input.fieldType)) {
      throw new Error(
        `[googleFormRepo.addMapping] fieldType không hợp lệ: '${String(input.fieldType)}'.`
      );
    }
    const value = sanitizeGoogleFormText(input.value, 500);
    const sortOrder = Number.isFinite(Number(input.sortOrder))
      ? Math.trunc(Number(input.sortOrder))
      : 0;

    const db = getDb();
    return runImmediateTransaction(db, () => {
      const profile = db
        .prepare(`SELECT id, configVersion FROM google_form_profiles WHERE id = ? LIMIT 1`)
        .get(profileId) as { id: number; configVersion: number } | undefined;
      if (!profile) {
        throw new Error(`[googleFormRepo.addMapping] Không tìm thấy profile id=${profileId}.`);
      }
      const configVersion =
        input.configVersion !== undefined &&
        Number.isInteger(input.configVersion) &&
        input.configVersion >= 1
          ? input.configVersion
          : Number(profile.configVersion || 1);

      const res = db
        .prepare(`
          INSERT INTO google_form_mappings (
            profileId, configVersion, question, fieldType, value, sortOrder,
            createdAt, updatedAt
          )
          VALUES (?, ?, ?, ?, ?, ?, datetime('now','localtime'), datetime('now','localtime'))
        `)
        .run(profileId, configVersion, question, input.fieldType, value, sortOrder);

      return db
        .prepare(`SELECT * FROM google_form_mappings WHERE id = ?`)
        .get(Number(res.lastInsertRowid)) as GoogleFormMappingRecord;
    });
  },

  deleteMapping(id: number | string, profileId?: number | string): boolean {
    const cleanId = parsePositiveGoogleFormIntId(id);
    if (cleanId === null) return false;
    const hasProfileFilter = profileId !== undefined;
    const cleanProfileId = hasProfileFilter ? parsePositiveGoogleFormIntId(profileId) : null;
    if (hasProfileFilter && cleanProfileId === null) return false;

    const db = getDb();
    return runImmediateTransaction(db, () => {
      const res =
        cleanProfileId !== null
          ? db
              .prepare(`DELETE FROM google_form_mappings WHERE id = ? AND profileId = ?`)
              .run(cleanId, cleanProfileId)
          : db.prepare(`DELETE FROM google_form_mappings WHERE id = ?`).run(cleanId);
      return res.changes > 0;
    });
  },

  replaceMappings(
    profileId: number,
    mappings: GoogleFormMappingInput[],
    opts?: { configVersion?: number; bumpConfigVersion?: boolean }
  ): { configVersion: number; mappings: GoogleFormMappingRecord[] } {
    if (!Number.isInteger(profileId) || profileId < 1) {
      throw new Error("[googleFormRepo.replaceMappings] profileId không hợp lệ.");
    }
    if (!Array.isArray(mappings)) {
      throw new Error("[googleFormRepo.replaceMappings] Danh sách mappings phải là mảng.");
    }
    const normalized = mappings.map((m, idx) => {
      const question = sanitizeGoogleFormText(m.question, 300);
      if (!question) {
        throw new Error(`[googleFormRepo.replaceMappings] Câu hỏi tại vị trí ${idx} bị trống.`);
      }
      if (!isGoogleFormFieldType(m.fieldType)) {
        throw new Error(
          `[googleFormRepo.replaceMappings] fieldType không hợp lệ tại vị trí ${idx}: '${String(m.fieldType)}'.`
        );
      }
      return {
        question,
        fieldType: m.fieldType,
        value: sanitizeGoogleFormText(m.value, 500),
        sortOrder:
          m.sortOrder !== undefined && Number.isFinite(Number(m.sortOrder))
            ? Math.trunc(Number(m.sortOrder))
            : idx,
      };
    });

    const db = getDb();
    return runImmediateTransaction(db, () => {
      const profile = db
        .prepare(`SELECT id, configVersion FROM google_form_profiles WHERE id = ? LIMIT 1`)
        .get(profileId) as { id: number; configVersion: number } | undefined;
      if (!profile) {
        throw new Error(`[googleFormRepo.replaceMappings] Không tìm thấy profile id=${profileId}.`);
      }

      let targetVersion: number;
      if (opts?.bumpConfigVersion === true) {
        targetVersion = Number(profile.configVersion || 1) + 1;
        db.prepare(`
          UPDATE google_form_profiles
          SET configVersion = ?, updatedAt = datetime('now','localtime')
          WHERE id = ?
        `).run(targetVersion, profileId);
      } else {
        targetVersion =
          opts?.configVersion !== undefined &&
          Number.isInteger(opts.configVersion) &&
          opts.configVersion >= 1
            ? opts.configVersion
            : Number(profile.configVersion || 1);
        db.prepare(
          `DELETE FROM google_form_mappings WHERE profileId = ? AND configVersion = ?`
        ).run(profileId, targetVersion);
      }

      const insertStmt = db.prepare(`
        INSERT INTO google_form_mappings (
          profileId, configVersion, question, fieldType, value, sortOrder,
          createdAt, updatedAt
        )
        VALUES (?, ?, ?, ?, ?, ?, datetime('now','localtime'), datetime('now','localtime'))
      `);
      for (const m of normalized) {
        insertStmt.run(profileId, targetVersion, m.question, m.fieldType, m.value, m.sortOrder);
      }

      const saved = db
        .prepare(
          `SELECT * FROM google_form_mappings
           WHERE profileId = ? AND configVersion = ?
           ORDER BY sortOrder ASC, id ASC`
        )
        .all(profileId, targetVersion) as GoogleFormMappingRecord[];

      return { configVersion: targetVersion, mappings: saved };
    });
  },

  // ------------------------------------------
  // Tier-1 Double-Click Request Key Lock
  // ------------------------------------------

  /**
   * Looks up a live `google_form_request_keys` entry. Automatically ignores and cleans up
   * expired keys or stale keys pointing to a `CANCELLED` batch with `0` started rows.
   */
  findRequestKey(requestKeySha256: string): GoogleFormRequestKeyRecord | undefined {
    const cleanHash = String(requestKeySha256 || "").trim();
    if (!cleanHash) return undefined;
    const nowMs = Date.now();
    const db = getDb();
    return runImmediateTransaction(db, () => {
      const existing = db
        .prepare(`SELECT * FROM google_form_request_keys WHERE requestKeySha256 = ? LIMIT 1`)
        .get(cleanHash) as GoogleFormRequestKeyRecord | undefined;
      if (!existing) return undefined;
      if (isStaleOrCancelledUnstartedRequestKey(db, existing, nowMs)) {
        db.prepare(`DELETE FROM google_form_request_keys WHERE requestKeySha256 = ?`).run(
          cleanHash
        );
        return undefined;
      }
      return existing;
    });
  },

  /**
   * Releases any `google_form_request_keys` row pointing to `batchId` ONLY IF `batchId` has
   * `0` rows in `('PENDING', 'SUBMITTING', 'SUCCESS', 'UNKNOWN', 'SIMULATED', 'DRY_RUN_OK')`
   * (and if the batch row exists, its status is `'CANCELLED'`), ensuring active, submitted,
   * simulated, or unknown idempotency keys are NEVER deleted.
   */
  releaseRequestKeyForCancelledBatch(batchId: string): number {
    const cleanBatchId = String(batchId || "").trim();
    if (!cleanBatchId) return 0;
    const db = getDb();
    return runImmediateTransaction(db, () => {
      const batchRow = db
        .prepare(`SELECT status FROM google_form_batches WHERE batchId = ? LIMIT 1`)
        .get(cleanBatchId) as { status?: string } | undefined;
      if (batchRow && batchRow.status !== "CANCELLED") {
        return 0;
      }
      const protectedRow = db
        .prepare(
          `SELECT COUNT(*) AS cnt FROM google_form_submissions
           WHERE batchId = ?
             AND status IN ('PENDING', 'SUBMITTING', 'SUCCESS', 'UNKNOWN', 'SIMULATED', 'DRY_RUN_OK')`
        )
        .get(cleanBatchId) as { cnt?: number } | undefined;
      if (Number(protectedRow?.cnt ?? 0) > 0) {
        return 0;
      }
      const res = db
        .prepare(`DELETE FROM google_form_request_keys WHERE batchId = ?`)
        .run(cleanBatchId);
      return res.changes;
    });
  },

  claimOrCheckRequestKey(input: GoogleFormClaimRequestKeyInput): GoogleFormClaimRequestKeyResult {
    const requestKeySha256 = String(input.requestKeySha256 || "").trim();
    const payloadHash = String(input.payloadHash || "").trim();
    const batchId = String(input.batchId || "").trim();
    if (!requestKeySha256 || !payloadHash || !batchId) {
      throw new Error(
        "[googleFormRepo.claimOrCheckRequestKey] Thiếu requestKeySha256, payloadHash hoặc batchId."
      );
    }
    if (!isGoogleFormExecutionMode(input.executionMode)) {
      throw new Error(
        `[googleFormRepo.claimOrCheckRequestKey] executionMode không hợp lệ: '${String(input.executionMode)}'.`
      );
    }

    const ttlHours = clampGoogleFormTtlHours(input.ttlHours);
    const nowMs = Date.now();
    const nowIso = new Date(nowMs).toISOString();
    const expiresAt = new Date(nowMs + ttlHours * 3600_000).toISOString();

    const db = getDb();
    return runImmediateTransaction(db, () => {
      const existing = db
        .prepare(`SELECT * FROM google_form_request_keys WHERE requestKeySha256 = ? LIMIT 1`)
        .get(requestKeySha256) as GoogleFormRequestKeyRecord | undefined;

      if (existing) {
        if (!isStaleOrCancelledUnstartedRequestKey(db, existing, nowMs)) {
          if (
            existing.payloadHash === payloadHash &&
            existing.executionMode === input.executionMode
          ) {
            return {
              status: "REPLAY_SAME_PAYLOAD" as const,
              existingBatchId: existing.batchId,
              record: existing,
            };
          }
          return {
            status: "CONFLICT_DIFFERENT_PAYLOAD" as const,
            existingBatchId: existing.batchId,
            existingExecutionMode: existing.executionMode,
            record: existing,
          };
        }
        // Expired or stale CANCELLED/unstarted key: remove before claiming fresh
        db.prepare(`DELETE FROM google_form_request_keys WHERE requestKeySha256 = ?`).run(
          requestKeySha256
        );
      }

      // Opportunistically prune expired keys
      db.prepare(`DELETE FROM google_form_request_keys WHERE expiresAt <= ?`).run(nowIso);

      db.prepare(`
        INSERT INTO google_form_request_keys (
          requestKeySha256, executionMode, payloadHash, batchId, expiresAt, createdAt
        )
        VALUES (?, ?, ?, ?, ?, datetime('now','localtime'))
      `).run(requestKeySha256, input.executionMode, payloadHash, batchId, expiresAt);

      const inserted = db
        .prepare(`SELECT * FROM google_form_request_keys WHERE requestKeySha256 = ? LIMIT 1`)
        .get(requestKeySha256) as GoogleFormRequestKeyRecord;

      return {
        status: "CREATED" as const,
        batchId,
        record: inserted,
      };
    });
  },

  // ------------------------------------------
  // Tier-2 Batch Creation & Management
  // ------------------------------------------

  createBatchWithRows(input: GoogleFormCreateBatchInput): GoogleFormCreateBatchResult {
    const batchIn = input?.batch;
    const rowsIn = input?.rows;

    if (!batchIn || !isGoogleFormExecutionMode(batchIn.executionMode)) {
      return {
        ok: false,
        code: "INVALID_INPUT",
        httpStatus: 400,
        error: "executionMode không hợp lệ.",
      };
    }

    const periodCheck = validatePeriodKey(batchIn.periodKey);
    if (!periodCheck.ok) {
      return {
        ok: false,
        code: "INVALID_INPUT",
        httpStatus: 400,
        error: periodCheck.error,
      };
    }
    const periodKey = periodCheck.periodKey;

    const rawFormId = sanitizeGoogleFormText(batchIn.formId, 200);
    const rawFormUrl = sanitizeGoogleFormText(batchIn.formUrl, 500);
    const formId =
      rawFormId || (batchIn.executionMode === "local_simulation" ? "LOCAL_SIMULATION" : "");
    const formUrl = rawFormUrl;

    if (batchIn.executionMode !== "local_simulation" && (!formId || !formUrl)) {
      return {
        ok: false,
        code: "INVALID_INPUT",
        httpStatus: 400,
        error: "Thiếu formId hoặc formUrl đã xác thực cho chế độ chạy Form.",
      };
    }

    if (!Number.isInteger(batchIn.profileId) || batchIn.profileId < 1) {
      return {
        ok: false,
        code: "INVALID_INPUT",
        httpStatus: 400,
        error: "profileId phải là số nguyên dương.",
      };
    }
    if (!Number.isInteger(batchIn.configVersion) || batchIn.configVersion < 1) {
      return {
        ok: false,
        code: "INVALID_INPUT",
        httpStatus: 400,
        error: "configVersion phải là số nguyên dương.",
      };
    }

    const approvedSnapshotHash = String(batchIn.approvedSnapshotHash || "").trim();
    const approvedPayloadJson = String(batchIn.approvedPayloadJson || "").trim();
    if (!approvedSnapshotHash || !approvedPayloadJson) {
      return {
        ok: false,
        code: "INVALID_INPUT",
        httpStatus: 400,
        error: "Thiếu approvedSnapshotHash hoặc approvedPayloadJson.",
      };
    }

    const initialStatus: GoogleFormBatchStatus = batchIn.status ?? "APPROVED";
    if (!isGoogleFormBatchStatus(initialStatus)) {
      return {
        ok: false,
        code: "INVALID_INPUT",
        httpStatus: 400,
        error: `Trạng thái lô không hợp lệ: '${String(initialStatus)}'.`,
      };
    }

    if (!Array.isArray(rowsIn) || rowsIn.length === 0) {
      return {
        ok: false,
        code: "INVALID_INPUT",
        httpStatus: 400,
        error: "Danh sách học viên cần duyệt không được để trống.",
      };
    }
    if (rowsIn.length > MAX_GOOGLE_FORM_STUDENTS_PER_BATCH) {
      return {
        ok: false,
        code: "INVALID_INPUT",
        httpStatus: 400,
        error: `Vượt quá giới hạn tối đa ${MAX_GOOGLE_FORM_STUDENTS_PER_BATCH} học viên mỗi lô (nhận ${rowsIn.length}).`,
      };
    }

    const cleanRows: Array<{
      submissionUuid: string;
      actualClassId: string;
      actualClassCode: string;
      obligationClassId: string;
      lmsStudentId: string;
      studentName: string;
    }> = [];

    for (let i = 0; i < rowsIn.length; i++) {
      const r = rowsIn[i];
      const actualClassId = sanitizeGoogleFormText(r?.actualClassId, 120);
      const actualClassCode = sanitizeGoogleFormText(r?.actualClassCode, 120).toUpperCase();
      const obligationClassId = sanitizeGoogleFormText(r?.obligationClassId, 120);
      const lmsStudentId = sanitizeGoogleFormText(r?.lmsStudentId, 120);
      const studentName = sanitizeGoogleFormText(r?.studentName, 200);
      if (!actualClassId || !actualClassCode || !obligationClassId || !lmsStudentId || !studentName) {
        return {
          ok: false,
          code: "INVALID_INPUT",
          httpStatus: 400,
          error: `Dòng học viên thứ ${i + 1} thiếu thông tin bắt buộc (actualClassId, actualClassCode, obligationClassId, lmsStudentId, studentName).`,
        };
      }
      cleanRows.push({
        submissionUuid: sanitizeGoogleFormText(r?.submissionUuid, 120) || crypto.randomUUID(),
        actualClassId,
        actualClassCode,
        obligationClassId,
        lmsStudentId,
        studentName,
      });
    }

    const resolutionsByStudent = new Map<string, GoogleFormObligationResolution>();
    if (Array.isArray(input.obligationResolutions)) {
      for (const res of input.obligationResolutions) {
        const sid = sanitizeGoogleFormText(res?.lmsStudentId, 120);
        if (!sid) continue;
        resolutionsByStudent.set(sid, {
          lmsStudentId: sid,
          resolutionKind: res.resolutionKind,
          obligationClassId: res.obligationClassId
            ? sanitizeGoogleFormText(res.obligationClassId, 120)
            : undefined,
          actualClassIds: Array.from(
            new Set(
              (Array.isArray(res.actualClassIds) ? res.actualClassIds : [])
                .map((id) => sanitizeGoogleFormText(id, 120))
                .filter(Boolean)
            )
          ),
          note: res.note ? sanitizeGoogleFormText(res.note, 500) : undefined,
        });
      }
    }

    const db = getDb();
    return runImmediateTransaction(db, (): GoogleFormCreateBatchResult => {
      const nowMs = Date.now();
      const nowIso = new Date(nowMs).toISOString();

      // 1. Optional Tier-1 request key double-click check inside the same atomic transaction
      const reqKey = input.requestKey;
      if (reqKey) {
        const keyHash = String(reqKey.requestKeySha256 || "").trim();
        const payloadHash = String(reqKey.payloadHash || "").trim();
        if (!keyHash || !payloadHash) {
          return {
            ok: false,
            code: "INVALID_INPUT",
            httpStatus: 400,
            error: "Thiếu requestKeySha256 hoặc payloadHash.",
          };
        }
        const existingKey = db
          .prepare(`SELECT * FROM google_form_request_keys WHERE requestKeySha256 = ? LIMIT 1`)
          .get(keyHash) as GoogleFormRequestKeyRecord | undefined;

        if (existingKey) {
          if (!isStaleOrCancelledUnstartedRequestKey(db, existingKey, nowMs)) {
            if (
              existingKey.payloadHash === payloadHash &&
              existingKey.executionMode === batchIn.executionMode
            ) {
              const existingBatch = db
                .prepare(`SELECT * FROM google_form_batches WHERE batchId = ? LIMIT 1`)
                .get(existingKey.batchId) as GoogleFormBatchRecord | undefined;
              const existingSubs = db
                .prepare(
                  `SELECT * FROM google_form_submissions WHERE batchId = ? ORDER BY id ASC`
                )
                .all(existingKey.batchId) as GoogleFormSubmissionRecord[];
              if (existingBatch) {
                return {
                  ok: true,
                  idempotencyStatus: "REPLAY_SAME_PAYLOAD",
                  batch: existingBatch,
                  submissions: existingSubs,
                };
              }
            }
            return {
              ok: false,
              code: "CONFLICT_DIFFERENT_PAYLOAD",
              httpStatus: 409,
              existingBatchId: existingKey.batchId,
              error:
                "Khóa chống bấm đúp (Idempotency Key) đã được sử dụng cho một nội dung duyệt khác. Vui lòng tạo lượt duyệt mới.",
            };
          }
          db.prepare(`DELETE FROM google_form_request_keys WHERE requestKeySha256 = ?`).run(
            keyHash
          );
        }
      }

      // 2. Check duplicate (obligationClassId, lmsStudentId) within incoming batch
      const seenObligations = new Map<string, (typeof cleanRows)[number]>();
      const inBatchDuplicates: GoogleFormOverlapConflict[] = [];
      for (const row of cleanRows) {
        const key = `${row.obligationClassId}::${row.lmsStudentId}`;
        const prev = seenObligations.get(key);
        if (prev) {
          inBatchDuplicates.push({
            conflictKey: `dup:${formId}:${periodKey}:${row.obligationClassId}:${row.lmsStudentId}`,
            kind: "DUPLICATE_OBLIGATION_IN_BATCH",
            severity: "BLOCKING",
            lmsStudentId: row.lmsStudentId,
            studentName: row.studentName,
            formId,
            periodKey,
            classes: [
              {
                actualClassId: prev.actualClassId,
                actualClassCode: prev.actualClassCode,
                obligationClassId: prev.obligationClassId,
                source: "CURRENT_BATCH",
              },
              {
                actualClassId: row.actualClassId,
                actualClassCode: row.actualClassCode,
                obligationClassId: row.obligationClassId,
                source: "CURRENT_BATCH",
              },
            ],
            resolved: false,
            message: `Học viên '${row.studentName}' bị trùng nghĩa vụ (obligationClassId=${row.obligationClassId}) trong cùng một lô duyệt.`,
          });
        } else {
          seenObligations.set(key, row);
        }
      }
      if (inBatchDuplicates.length > 0) {
        return {
          ok: false,
          code: "DUPLICATE_OBLIGATION_IN_BATCH",
          httpStatus: 409,
          conflicts: inBatchDuplicates,
          error: `Phát hiện ${inBatchDuplicates.length} dòng trùng cùng nghĩa vụ học viên trong cùng lô duyệt.`,
        };
      }

      // 3. Check locked PENDING/SUBMITTING/SUCCESS/UNKNOWN rows in DB (INCLUDING hiddenAt IS NOT NULL!)
      //    Match by either `obligationClassId` OR `actualClassId` so a makeup class row that
      //    already fulfilled a shared primary obligation cannot be re-submitted under its own ID,
      //    and concurrent duplicate batches cannot queue while earlier rows are still PENDING.
      const lockedStmt = db.prepare(`
        SELECT * FROM google_form_submissions
        WHERE executionMode = ?
          AND formId = ?
          AND periodKey = ?
          AND lmsStudentId = ?
          AND (obligationClassId IN (?, ?) OR actualClassId IN (?, ?))
          AND status IN ('PENDING', 'SUBMITTING', 'SUCCESS', 'UNKNOWN')
        LIMIT 1
      `);

      const lockedConflicts: GoogleFormOverlapConflict[] = [];
      for (const row of cleanRows) {
        const existingLocked = lockedStmt.get(
          batchIn.executionMode,
          formId,
          periodKey,
          row.lmsStudentId,
          row.obligationClassId,
          row.actualClassId,
          row.obligationClassId,
          row.actualClassId
        ) as GoogleFormSubmissionRecord | undefined;
        if (existingLocked) {
          lockedConflicts.push({
            conflictKey: `locked:${batchIn.executionMode}:${formId}:${periodKey}:${row.obligationClassId}:${row.lmsStudentId}`,
            kind: "ALREADY_LOCKED_SUBMISSION",
            severity: "BLOCKING",
            lmsStudentId: row.lmsStudentId,
            studentName: row.studentName,
            formId,
            periodKey,
            classes: [
              {
                actualClassId: existingLocked.actualClassId,
                actualClassCode: existingLocked.actualClassCode,
                obligationClassId: existingLocked.obligationClassId,
                source: "EXISTING_SUBMISSION",
                submissionUuid: existingLocked.submissionUuid,
                batchId: existingLocked.batchId,
                status: existingLocked.status,
                hiddenAt: existingLocked.hiddenAt,
              },
              {
                actualClassId: row.actualClassId,
                actualClassCode: row.actualClassCode,
                obligationClassId: row.obligationClassId,
                source: "CURRENT_BATCH",
              },
            ],
            resolved: false,
            message: `Học viên '${row.studentName}' đã có bản ghi đang khóa (${existingLocked.status}${existingLocked.hiddenAt ? ", đã ẩn lịch sử" : ""}) cho cùng kỳ nộp và nghĩa vụ lớp.`,
          });
        }
      }
      if (lockedConflicts.length > 0) {
        return {
          ok: false,
          code: "DUPLICATE_LOCKED_SUBMISSION",
          httpStatus: 409,
          conflicts: lockedConflicts,
          error: `Chặn duyệt lô vì có ${lockedConflicts.length} học viên đã ở trạng thái khóa PENDING/SUBMITTING/SUCCESS/UNKNOWN trong kỳ '${periodKey}'.`,
        };
      }

      // 4. Check cross-class same-student conflicts across same (executionMode, formId, periodKey)
      //    (BOTH within current batch AND against existing PENDING/SUBMITTING/SUCCESS/UNKNOWN rows including hidden history!)
      const existingByStudentStmt = db.prepare(`
        SELECT * FROM google_form_submissions
        WHERE executionMode = ?
          AND formId = ?
          AND periodKey = ?
          AND lmsStudentId = ?
          AND status IN ('PENDING', 'SUBMITTING', 'SUCCESS', 'UNKNOWN')
        ORDER BY id DESC
      `);

      const rowsByStudent = new Map<string, typeof cleanRows>();
      for (const row of cleanRows) {
        const list = rowsByStudent.get(row.lmsStudentId) ?? [];
        list.push(row);
        rowsByStudent.set(row.lmsStudentId, list);
      }

      const crossClassConflicts: GoogleFormOverlapConflict[] = [];
      for (const [lmsStudentId, stuRows] of rowsByStudent.entries()) {
        const existingRows = existingByStudentStmt.all(
          batchIn.executionMode,
          formId,
          periodKey,
          lmsStudentId
        ) as GoogleFormSubmissionRecord[];

        const distinctActualClassIds = new Set<string>();
        for (const r of stuRows) distinctActualClassIds.add(r.actualClassId);
        for (const e of existingRows) distinctActualClassIds.add(e.actualClassId);

        if (distinctActualClassIds.size < 2) continue;

        const resolution = resolutionsByStudent.get(lmsStudentId);
        const resolutionCoversAll =
          resolution !== undefined &&
          Array.from(distinctActualClassIds).every((cid) =>
            resolution.actualClassIds.includes(cid)
          );

        let isValidResolution = false;
        let reason = `Học viên '${stuRows[0].studentName}' xuất hiện ở ${distinctActualClassIds.size} lớp khác nhau trong cùng kỳ '${periodKey}' và chưa có xác nhận tách/gộp nghĩa vụ từ giáo viên.`;

        if (resolution && resolutionCoversAll) {
          if (resolution.resolutionKind === "INDEPENDENT_COURSES") {
            const allMatchActual = stuRows.every(
              (r) => r.obligationClassId === r.actualClassId
            );
            if (allMatchActual) {
              isValidResolution = true;
            } else {
              reason = `Xác nhận 2 môn độc lập cho '${stuRows[0].studentName}' yêu cầu obligationClassId phải khớp với actualClassId của từng lớp.`;
            }
          } else if (resolution.resolutionKind === "SHARED_MAKEUP_OBLIGATION") {
            const sharedOblId = resolution.obligationClassId?.trim() || "";
            const hasExistingLockedInGroup = existingRows.some(
              (e) =>
                (e.status === "PENDING" ||
                  e.status === "SUBMITTING" ||
                  e.status === "SUCCESS" ||
                  e.status === "UNKNOWN") &&
                (e.obligationClassId === sharedOblId ||
                  resolution.actualClassIds.includes(e.actualClassId))
            );
            if (!sharedOblId) {
              reason = `Xác nhận gộp nghĩa vụ học bù cho '${stuRows[0].studentName}' bắt buộc phải chỉ định rõ obligationClassId của lớp chính.`;
            } else if (hasExistingLockedInGroup) {
              reason = `Nghĩa vụ học bù gộp của '${stuRows[0].studentName}' đã có bản ghi khóa PENDING/SUBMITTING/SUCCESS/UNKNOWN ở một trong các lớp liên quan.`;
            } else if (stuRows.every((r) => r.obligationClassId === sharedOblId)) {
              isValidResolution = true;
            } else {
              reason = `Dòng duyệt của '${stuRows[0].studentName}' không khớp obligationClassId đã xác nhận ('${sharedOblId}').`;
            }
          }
        }

        if (!isValidResolution) {
          crossClassConflicts.push({
            conflictKey: `cross:${batchIn.executionMode}:${formId}:${periodKey}:${lmsStudentId}`,
            kind: "SAME_STUDENT_MULTI_CLASS",
            severity: "BLOCKING",
            lmsStudentId,
            studentName: stuRows[0].studentName,
            formId,
            periodKey,
            classes: [
              ...existingRows.map((e) => ({
                actualClassId: e.actualClassId,
                actualClassCode: e.actualClassCode,
                obligationClassId: e.obligationClassId,
                source: "EXISTING_SUBMISSION" as const,
                submissionUuid: e.submissionUuid,
                batchId: e.batchId,
                status: e.status,
                hiddenAt: e.hiddenAt,
              })),
              ...stuRows.map((r) => ({
                actualClassId: r.actualClassId,
                actualClassCode: r.actualClassCode,
                obligationClassId: r.obligationClassId,
                source: "CURRENT_BATCH" as const,
              })),
            ],
            resolved: false,
            message: reason,
          });
        }
      }

      if (crossClassConflicts.length > 0) {
        return {
          ok: false,
          code: "UNRESOLVED_CROSS_CLASS_CONFLICT",
          httpStatus: 409,
          conflicts: crossClassConflicts,
          error: `Chặn duyệt lô vì có ${crossClassConflicts.length} học viên xuất hiện ở nhiều lớp trong cùng kỳ '${periodKey}' chưa được xác nhận nghĩa vụ hợp lệ.`,
        };
      }

      // 5. Atomically insert batch, PENDING submission rows, and optional Tier-1 request key
      const batchId = sanitizeGoogleFormText(batchIn.batchId, 120) || crypto.randomUUID();

      db.prepare(`
        INSERT INTO google_form_batches (
          batchId, profileId, formId, formUrl, configVersion, periodKey,
          executionMode, approvedSnapshotHash, approvedPayloadJson,
          status, totalRows, completedRows, startedAt, finishedAt,
          createdAt, updatedAt
        )
        VALUES (
          ?, ?, ?, ?, ?, ?,
          ?, ?, ?,
          ?, ?, 0, NULL, NULL,
          datetime('now','localtime'), datetime('now','localtime')
        )
      `).run(
        batchId,
        batchIn.profileId,
        formId,
        formUrl,
        batchIn.configVersion,
        periodKey,
        batchIn.executionMode,
        approvedSnapshotHash,
        approvedPayloadJson,
        initialStatus,
        cleanRows.length
      );

      const insertSubStmt = db.prepare(`
        INSERT INTO google_form_submissions (
          submissionUuid, batchId, executionMode, formId, periodKey,
          actualClassId, actualClassCode, obligationClassId,
          lmsStudentId, studentName, status, httpStatus,
          confirmationMatched, message, screenshotPath, hiddenAt,
          createdAt, updatedAt
        )
        VALUES (
          ?, ?, ?, ?, ?,
          ?, ?, ?,
          ?, ?, 'PENDING', NULL,
          0, '', NULL, NULL,
          datetime('now','localtime'), datetime('now','localtime')
        )
      `);

      for (const row of cleanRows) {
        insertSubStmt.run(
          row.submissionUuid,
          batchId,
          batchIn.executionMode,
          formId,
          periodKey,
          row.actualClassId,
          row.actualClassCode,
          row.obligationClassId,
          row.lmsStudentId,
          row.studentName
        );
      }

      if (reqKey) {
        const ttlHours = clampGoogleFormTtlHours(reqKey.ttlHours);
        const expiresAt = new Date(nowMs + ttlHours * 3600_000).toISOString();
        db.prepare(`DELETE FROM google_form_request_keys WHERE expiresAt <= ?`).run(nowIso);
        db.prepare(`
          INSERT INTO google_form_request_keys (
            requestKeySha256, executionMode, payloadHash, batchId, expiresAt, createdAt
          )
          VALUES (?, ?, ?, ?, ?, datetime('now','localtime'))
        `).run(
          reqKey.requestKeySha256.trim(),
          batchIn.executionMode,
          reqKey.payloadHash.trim(),
          batchId,
          expiresAt
        );
      }

      const insertedBatch = db
        .prepare(`SELECT * FROM google_form_batches WHERE batchId = ? LIMIT 1`)
        .get(batchId) as GoogleFormBatchRecord;
      const insertedSubs = db
        .prepare(`SELECT * FROM google_form_submissions WHERE batchId = ? ORDER BY id ASC`)
        .all(batchId) as GoogleFormSubmissionRecord[];

      return {
        ok: true,
        idempotencyStatus: "CREATED",
        batch: insertedBatch,
        submissions: insertedSubs,
      };
    });
  },

  getBatch(batchId: string): GoogleFormBatchRecord | undefined {
    const cleanId = String(batchId || "").trim();
    if (!cleanId) return undefined;
    const db = getDb();
    return db
      .prepare(`SELECT * FROM google_form_batches WHERE batchId = ? LIMIT 1`)
      .get(cleanId) as GoogleFormBatchRecord | undefined;
  },

  updateBatchStatus(params: {
    batchId: string;
    status: GoogleFormBatchStatus;
    completedRows?: number;
    startedAt?: string | null;
    finishedAt?: string | null;
  }): GoogleFormBatchRecord | undefined {
    const batchId = String(params.batchId || "").trim();
    if (!batchId) {
      throw new Error("[googleFormRepo.updateBatchStatus] Thiếu batchId.");
    }
    if (!isGoogleFormBatchStatus(params.status)) {
      throw new Error(
        `[googleFormRepo.updateBatchStatus] Trạng thái batch không hợp lệ: '${String(params.status)}'.`
      );
    }

    const db = getDb();
    return runImmediateTransaction(db, () => {
      const existing = db
        .prepare(`SELECT * FROM google_form_batches WHERE batchId = ? LIMIT 1`)
        .get(batchId) as GoogleFormBatchRecord | undefined;
      if (!existing) return undefined;

      const completedRows =
        params.completedRows !== undefined && Number.isFinite(Number(params.completedRows))
          ? Math.max(0, Math.trunc(Number(params.completedRows)))
          : Number(existing.completedRows || 0);
      const startedAt =
        params.startedAt !== undefined ? params.startedAt : (existing.startedAt ?? null);
      const finishedAt =
        params.finishedAt !== undefined ? params.finishedAt : (existing.finishedAt ?? null);

      db.prepare(`
        UPDATE google_form_batches
        SET status = ?,
            completedRows = ?,
            startedAt = ?,
            finishedAt = ?,
            updatedAt = datetime('now','localtime')
        WHERE batchId = ?
      `).run(params.status, completedRows, startedAt, finishedAt, batchId);

      return db
        .prepare(`SELECT * FROM google_form_batches WHERE batchId = ? LIMIT 1`)
        .get(batchId) as GoogleFormBatchRecord | undefined;
    });
  },

  listBatches(opts?: GoogleFormListBatchesOptions): GoogleFormBatchRecord[] {
    const db = getDb();
    const where: string[] = [];
    const args: unknown[] = [];

    if (opts?.formId) {
      where.push(`formId = ?`);
      args.push(opts.formId.trim());
    }
    if (opts?.periodKey) {
      where.push(`periodKey = ?`);
      args.push(opts.periodKey.trim().toUpperCase());
    }
    if (opts?.executionMode && isGoogleFormExecutionMode(opts.executionMode)) {
      where.push(`executionMode = ?`);
      args.push(opts.executionMode);
    }

    const limit =
      typeof opts?.limit === "number" && Number.isFinite(opts.limit)
        ? Math.min(200, Math.max(1, Math.trunc(opts.limit)))
        : 50;
    args.push(limit);

    const whereSql = where.length > 0 ? `WHERE ${where.join(" AND ")}` : "";
    return db
      .prepare(
        `SELECT * FROM google_form_batches ${whereSql} ORDER BY createdAt DESC, rowid DESC LIMIT ?`
      )
      .all(...args) as GoogleFormBatchRecord[];
  },

  // ------------------------------------------
  // Tier-3 Submission Lifecycle & Partial Unique Lock
  // ------------------------------------------

  transitionSubmissionToSubmitting(
    submissionUuid: string
  ): GoogleFormTransitionSubmittingResult {
    const cleanUuid = String(submissionUuid || "").trim();
    if (!cleanUuid) {
      return {
        ok: false,
        code: "NOT_FOUND",
        error: "Thiếu submissionUuid.",
      };
    }

    const db = getDb();
    return runImmediateTransaction(db, (): GoogleFormTransitionSubmittingResult => {
      const existing = db
        .prepare(`SELECT * FROM google_form_submissions WHERE submissionUuid = ? LIMIT 1`)
        .get(cleanUuid) as GoogleFormSubmissionRecord | undefined;

      if (!existing) {
        return {
          ok: false,
          code: "NOT_FOUND",
          error: `Không tìm thấy bản ghi nộp Form '${cleanUuid}'.`,
        };
      }

      if (existing.status !== "PENDING") {
        return {
          ok: false,
          code: "INVALID_STATE_TRANSITION",
          error: `Chỉ có thể chuyển trạng thái sang SUBMITTING từ PENDING (hiện tại: ${existing.status}).`,
        };
      }

      const conflicting = db
        .prepare(`
          SELECT * FROM google_form_submissions
          WHERE executionMode = ?
            AND formId = ?
            AND periodKey = ?
            AND lmsStudentId = ?
            AND (obligationClassId IN (?, ?) OR actualClassId IN (?, ?))
            AND status IN ('SUBMITTING', 'SUCCESS', 'UNKNOWN')
            AND submissionUuid != ?
          LIMIT 1
        `)
        .get(
          existing.executionMode,
          existing.formId,
          existing.periodKey,
          existing.lmsStudentId,
          existing.obligationClassId,
          existing.actualClassId,
          existing.obligationClassId,
          existing.actualClassId,
          cleanUuid
        ) as GoogleFormSubmissionRecord | undefined;

      if (conflicting) {
        return {
          ok: false,
          code: "DUPLICATE_LOCKED_SUBMISSION",
          existingLocked: conflicting,
          error: `Học viên '${existing.studentName}' đã bị khóa nộp trùng (${conflicting.status}) cho cùng kỳ '${existing.periodKey}' và nghĩa vụ '${existing.obligationClassId}'.`,
        };
      }

      try {
        const res = db
          .prepare(`
            UPDATE google_form_submissions
            SET status = 'SUBMITTING',
                updatedAt = datetime('now','localtime')
            WHERE submissionUuid = ?
              AND status = 'PENDING'
          `)
          .run(cleanUuid);

        if (res.changes !== 1) {
          return {
            ok: false,
            code: "INVALID_STATE_TRANSITION",
            error: `Xung đột chuyển trạng thái sang SUBMITTING cho '${cleanUuid}'.`,
          };
        }
      } catch (err) {
        if (isSqliteUniqueConstraintError(err)) {
          return {
            ok: false,
            code: "DUPLICATE_LOCKED_SUBMISSION",
            error: `Khóa duy nhất SQLite chặn nộp trùng cho học viên '${existing.studentName}' trong kỳ '${existing.periodKey}'.`,
          };
        }
        throw err;
      }

      const updated = db
        .prepare(`SELECT * FROM google_form_submissions WHERE submissionUuid = ? LIMIT 1`)
        .get(cleanUuid) as GoogleFormSubmissionRecord;

      return { ok: true, record: updated };
    });
  },

  finalizeSubmission(
    params: GoogleFormFinalizeSubmissionInput
  ): GoogleFormSubmissionRecord | undefined {
    const cleanUuid = String(params.submissionUuid || "").trim();
    if (!cleanUuid) {
      throw new Error("[googleFormRepo.finalizeSubmission] Thiếu submissionUuid.");
    }
    if (!FINALIZABLE_GOOGLE_FORM_STATUSES.has(params.status)) {
      throw new Error(
        `[googleFormRepo.finalizeSubmission] Trạng thái đích không hợp lệ: '${String(params.status)}'.`
      );
    }

    const db = getDb();
    return runImmediateTransaction(db, () => {
      const existing = db
        .prepare(`SELECT * FROM google_form_submissions WHERE submissionUuid = ? LIMIT 1`)
        .get(cleanUuid) as GoogleFormSubmissionRecord | undefined;
      if (!existing) return undefined;

      // Never overwrite an already-terminal submission (use reconcileUnknownSubmission for UNKNOWN)
      if (existing.status !== "PENDING" && existing.status !== "SUBMITTING") {
        return existing;
      }

      const nextHttpStatus =
        params.httpStatus !== undefined
          ? params.httpStatus === null
            ? null
            : Math.trunc(Number(params.httpStatus))
          : existing.httpStatus;
      const nextConfirmationMatched =
        params.confirmationMatched !== undefined
          ? params.confirmationMatched
            ? 1
            : 0
          : Number(existing.confirmationMatched || 0);
      const nextMessage =
        params.message !== undefined
          ? sanitizeGoogleFormText(params.message, 1500)
          : existing.message;
      const nextScreenshotPath =
        params.screenshotPath !== undefined ? params.screenshotPath : existing.screenshotPath;

      db.prepare(`
        UPDATE google_form_submissions
        SET status = ?,
            httpStatus = ?,
            confirmationMatched = ?,
            message = ?,
            screenshotPath = ?,
            updatedAt = datetime('now','localtime')
        WHERE submissionUuid = ?
          AND status IN ('PENDING', 'SUBMITTING')
      `).run(
        params.status,
        nextHttpStatus,
        nextConfirmationMatched,
        nextMessage,
        nextScreenshotPath,
        cleanUuid
      );

      // Keep parent batch completedRows consistent
      const doneRow = db
        .prepare(`
          SELECT COUNT(*) AS cnt FROM google_form_submissions
          WHERE batchId = ? AND status NOT IN ('PENDING', 'SUBMITTING')
        `)
        .get(existing.batchId) as { cnt?: number } | undefined;
      db.prepare(`
        UPDATE google_form_batches
        SET completedRows = ?, updatedAt = datetime('now','localtime')
        WHERE batchId = ?
      `).run(Number(doneRow?.cnt ?? 0), existing.batchId);

      return db
        .prepare(`SELECT * FROM google_form_submissions WHERE submissionUuid = ? LIMIT 1`)
        .get(cleanUuid) as GoogleFormSubmissionRecord | undefined;
    });
  },

  markPendingRowsCancelledNotStarted(batchId: string, reason = "Đã dừng bởi giáo viên trước khi bắt đầu nộp."): number {
    const cleanBatchId = String(batchId || "").trim();
    if (!cleanBatchId) return 0;
    const cleanReason = sanitizeGoogleFormText(reason, 1000);
    const db = getDb();
    return runImmediateTransaction(db, () => {
      const res = db
        .prepare(`
          UPDATE google_form_submissions
          SET status = 'CANCELLED_NOT_STARTED',
              message = ?,
              updatedAt = datetime('now','localtime')
          WHERE batchId = ?
            AND status = 'PENDING'
        `)
        .run(cleanReason, cleanBatchId);

      const doneRow = db
        .prepare(`
          SELECT COUNT(*) AS cnt FROM google_form_submissions
          WHERE batchId = ? AND status NOT IN ('PENDING', 'SUBMITTING')
        `)
        .get(cleanBatchId) as { cnt?: number } | undefined;
      db.prepare(`
        UPDATE google_form_batches
        SET completedRows = ?, updatedAt = datetime('now','localtime')
        WHERE batchId = ?
      `).run(Number(doneRow?.cnt ?? 0), cleanBatchId);

      return res.changes;
    });
  },

  listSubmissions(opts?: GoogleFormListSubmissionsOptions): GoogleFormSubmissionRecord[] {
    const db = getDb();
    const where: string[] = [];
    const args: unknown[] = [];

    if (!opts?.includeHidden) {
      where.push(`hiddenAt IS NULL`);
    }
    if (opts?.batchId) {
      where.push(`batchId = ?`);
      args.push(opts.batchId.trim());
    }
    if (opts?.formId) {
      where.push(`formId = ?`);
      args.push(opts.formId.trim());
    }
    if (opts?.periodKey) {
      where.push(`periodKey = ?`);
      args.push(opts.periodKey.trim().toUpperCase());
    }
    if (opts?.executionMode && isGoogleFormExecutionMode(opts.executionMode)) {
      where.push(`executionMode = ?`);
      args.push(opts.executionMode);
    }
    if (opts?.status && isGoogleFormSubmissionStatus(opts.status)) {
      where.push(`status = ?`);
      args.push(opts.status);
    }

    const limit =
      typeof opts?.limit === "number" && Number.isFinite(opts.limit)
        ? Math.min(1000, Math.max(1, Math.trunc(opts.limit)))
        : 200;
    args.push(limit);

    const dir = opts?.order ? (opts.order === "asc" ? "ASC" : "DESC") : opts?.batchId ? "ASC" : "DESC";
    const whereSql = where.length > 0 ? `WHERE ${where.join(" AND ")}` : "";

    return db
      .prepare(`SELECT * FROM google_form_submissions ${whereSql} ORDER BY id ${dir} LIMIT ?`)
      .all(...args) as GoogleFormSubmissionRecord[];
  },

  getSubmissionById(id: number): GoogleFormSubmissionRecord | undefined {
    if (!Number.isInteger(id) || id < 1) return undefined;
    const db = getDb();
    return db
      .prepare(`SELECT * FROM google_form_submissions WHERE id = ? LIMIT 1`)
      .get(id) as GoogleFormSubmissionRecord | undefined;
  },

  getSubmissionByUuid(uuid: string): GoogleFormSubmissionRecord | undefined {
    const cleanUuid = String(uuid || "").trim();
    if (!cleanUuid) return undefined;
    const db = getDb();
    return db
      .prepare(`SELECT * FROM google_form_submissions WHERE submissionUuid = ? LIMIT 1`)
      .get(cleanUuid) as GoogleFormSubmissionRecord | undefined;
  },

  /**
   * Returns all locked/active (`PENDING`, `SUBMITTING`, `SUCCESS`, `UNKNOWN`) rows for a student in a `(formId, periodKey)`
   * INCLUDING rows whose history has been hidden (`hiddenAt IS NOT NULL`).
   */
  findActiveOrLockedSubmissionsForStudent(params: {
    formId: string;
    periodKey: string;
    lmsStudentId: string;
    executionMode?: GoogleFormExecutionMode;
  }): GoogleFormSubmissionRecord[] {
    const formId = String(params.formId || "").trim();
    const periodKey = String(params.periodKey || "").trim().toUpperCase();
    const lmsStudentId = String(params.lmsStudentId || "").trim();
    if (!formId || !periodKey || !lmsStudentId) return [];

    const db = getDb();
    if (params.executionMode && isGoogleFormExecutionMode(params.executionMode)) {
      return db
        .prepare(`
          SELECT * FROM google_form_submissions
          WHERE formId = ?
            AND periodKey = ?
            AND lmsStudentId = ?
            AND executionMode = ?
            AND status IN ('PENDING', 'SUBMITTING', 'SUCCESS', 'UNKNOWN')
          ORDER BY id DESC
        `)
        .all(formId, periodKey, lmsStudentId, params.executionMode) as GoogleFormSubmissionRecord[];
    }

    return db
      .prepare(`
        SELECT * FROM google_form_submissions
        WHERE formId = ?
          AND periodKey = ?
          AND lmsStudentId = ?
          AND status IN ('PENDING', 'SUBMITTING', 'SUCCESS', 'UNKNOWN')
        ORDER BY id DESC
      `)
      .all(formId, periodKey, lmsStudentId) as GoogleFormSubmissionRecord[];
  },

  /**
   * Soft-hides visible terminal history rows by setting `hiddenAt = datetime('now','localtime')`.
   * NEVER touches `PENDING`/`SUBMITTING` rows and NEVER deletes any production lock row!
   */
  hideVisibleHistory(opts?: {
    executionMode?: GoogleFormExecutionMode;
    formId?: string;
    periodKey?: string;
  }): number {
    const db = getDb();
    const where: string[] = [
      `hiddenAt IS NULL`,
      `status NOT IN ('PENDING', 'SUBMITTING')`,
    ];
    const args: unknown[] = [];

    if (opts?.executionMode && isGoogleFormExecutionMode(opts.executionMode)) {
      where.push(`executionMode = ?`);
      args.push(opts.executionMode);
    }
    if (opts?.formId) {
      where.push(`formId = ?`);
      args.push(opts.formId.trim());
    }
    if (opts?.periodKey) {
      where.push(`periodKey = ?`);
      args.push(opts.periodKey.trim().toUpperCase());
    }

    return runImmediateTransaction(db, () => {
      const res = db
        .prepare(`
          UPDATE google_form_submissions
          SET hiddenAt = datetime('now','localtime'),
              updatedAt = datetime('now','localtime')
          WHERE ${where.join(" AND ")}
        `)
        .run(...args);
      return res.changes;
    });
  },

  clearSubmissionScreenshotPath(id: number): boolean {
    if (!Number.isInteger(id) || id < 1) return false;
    const db = getDb();
    return runImmediateTransaction(db, () => {
      const res = db
        .prepare(`
          UPDATE google_form_submissions
          SET screenshotPath = NULL,
              updatedAt = datetime('now','localtime')
          WHERE id = ?
        `)
        .run(id);
      return res.changes > 0;
    });
  },

  reconcileUnknownSubmission(
    submissionUuid: string,
    resolvedStatus: GoogleFormReconcileStatus,
    note: string
  ): GoogleFormSubmissionRecord {
    const cleanUuid = String(submissionUuid || "").trim();
    const cleanNote = sanitizeGoogleFormText(note, 1000);
    if (!cleanUuid) {
      throw new Error("[googleFormRepo.reconcileUnknownSubmission] Thiếu submissionUuid.");
    }
    if (!isGoogleFormReconcileStatus(resolvedStatus)) {
      throw new Error(
        `[googleFormRepo.reconcileUnknownSubmission] resolvedStatus không hợp lệ: '${String(resolvedStatus)}'.`
      );
    }
    if (!cleanNote) {
      throw new Error(
        "[googleFormRepo.reconcileUnknownSubmission] Bắt buộc nhập ghi chú đối chiếu (note)."
      );
    }

    const db = getDb();
    return runImmediateTransaction(db, () => {
      const existing = db
        .prepare(`SELECT * FROM google_form_submissions WHERE submissionUuid = ? LIMIT 1`)
        .get(cleanUuid) as GoogleFormSubmissionRecord | undefined;

      if (!existing) {
        throw new Error(
          `[googleFormRepo.reconcileUnknownSubmission] Không tìm thấy bản ghi '${cleanUuid}'.`
        );
      }
      if (existing.status !== "UNKNOWN") {
        throw new Error(
          `[googleFormRepo.reconcileUnknownSubmission] Chỉ đối chiếu được bản ghi đang ở trạng thái UNKNOWN (hiện tại: ${existing.status}).`
        );
      }

      const auditLine = `[Đối chiếu thủ công -> ${resolvedStatus}]: ${cleanNote}`;
      const nextMessage = existing.message
        ? `${existing.message}\n${auditLine}`.slice(0, 1500)
        : auditLine;
      const nextConfirmationMatched =
        resolvedStatus === "SUCCESS" ? 1 : Number(existing.confirmationMatched || 0);

      const res = db
        .prepare(`
          UPDATE google_form_submissions
          SET status = ?,
              confirmationMatched = ?,
              message = ?,
              updatedAt = datetime('now','localtime')
          WHERE submissionUuid = ?
            AND status = 'UNKNOWN'
        `)
        .run(resolvedStatus, nextConfirmationMatched, nextMessage, cleanUuid);

      if (res.changes !== 1) {
        throw new Error(
          `[googleFormRepo.reconcileUnknownSubmission] Xung đột cập nhật đối chiếu cho '${cleanUuid}'.`
        );
      }

      // Recompute parent batch status & completedRows atomically in the same transaction (#9)
      const batchSubs = db
        .prepare(`SELECT status FROM google_form_submissions WHERE batchId = ? ORDER BY id ASC`)
        .all(existing.batchId) as Array<{ status: GoogleFormSubmissionStatus }>;
      const completedRows = batchSubs.filter(
        (s) => s.status !== "PENDING" && s.status !== "SUBMITTING"
      ).length;
      const hasInFlight = batchSubs.some(
        (s) => s.status === "PENDING" || s.status === "SUBMITTING"
      );

      if (!hasInFlight) {
        const nextBatchStatus = computeGoogleFormBatchStatusFromRows(batchSubs);
        const nowIso = new Date().toISOString();
        db.prepare(`
          UPDATE google_form_batches
          SET status = ?,
              completedRows = ?,
              finishedAt = COALESCE(finishedAt, ?),
              updatedAt = datetime('now','localtime')
          WHERE batchId = ?
        `).run(nextBatchStatus, completedRows, nowIso, existing.batchId);
      } else {
        db.prepare(`
          UPDATE google_form_batches
          SET completedRows = ?,
              updatedAt = datetime('now','localtime')
          WHERE batchId = ?
        `).run(completedRows, existing.batchId);
      }

      return db
        .prepare(`SELECT * FROM google_form_submissions WHERE submissionUuid = ? LIMIT 1`)
        .get(cleanUuid) as GoogleFormSubmissionRecord;
    });
  },

  acquireGoogleFormBatchLease(
    batchId: string,
    opts: { ownerId: string; ownerPid?: number | null; leaseMs?: number; nowIso?: string }
  ): boolean {
    const cleanBatchId = String(batchId || "").trim();
    const cleanOwnerId = sanitizeGoogleFormText(opts?.ownerId, 160);
    if (!cleanBatchId || !cleanOwnerId) return false;
    const nowIso =
      typeof opts?.nowIso === "string" && opts.nowIso.trim()
        ? opts.nowIso.trim()
        : new Date().toISOString();
    const parsedNow = Date.parse(nowIso);
    const nowMs = Number.isFinite(parsedNow) ? parsedNow : Date.now();
    const leaseMs = Math.max(5_000, Math.trunc(Number(opts?.leaseMs ?? 90_000)));
    const leaseExpiresAt = new Date(nowMs + leaseMs).toISOString();
    const ownerPid =
      opts?.ownerPid === null
        ? null
        : Number.isInteger(opts?.ownerPid) && Number(opts.ownerPid) > 0
          ? Number(opts.ownerPid)
          : process.pid;

    const db = getDb();
    return runImmediateTransaction(db, () => {
      const existing = db
        .prepare(`SELECT * FROM google_form_batches WHERE batchId = ? LIMIT 1`)
        .get(cleanBatchId) as GoogleFormBatchRecord | undefined;
      if (!existing) return false;
      if (
        existing.ownerId &&
        existing.ownerId !== cleanOwnerId &&
        isGoogleFormBatchLeaseActive(existing, nowMs)
      ) {
        return false;
      }
      const res = db
        .prepare(`
          UPDATE google_form_batches
          SET ownerId = ?,
              ownerPid = ?,
              leaseExpiresAt = ?,
              heartbeatAt = ?,
              updatedAt = datetime('now','localtime')
          WHERE batchId = ?
        `)
        .run(cleanOwnerId, ownerPid, leaseExpiresAt, nowIso, cleanBatchId);
      return res.changes === 1;
    });
  },

  renewGoogleFormBatchLease(
    batchId: string,
    opts: { ownerId: string; ownerPid?: number | null; leaseMs?: number; nowIso?: string }
  ): boolean {
    const cleanBatchId = String(batchId || "").trim();
    const cleanOwnerId = sanitizeGoogleFormText(opts?.ownerId, 160);
    if (!cleanBatchId || !cleanOwnerId) return false;
    const nowIso =
      typeof opts?.nowIso === "string" && opts.nowIso.trim()
        ? opts.nowIso.trim()
        : new Date().toISOString();
    const parsedNow = Date.parse(nowIso);
    const nowMs = Number.isFinite(parsedNow) ? parsedNow : Date.now();
    const leaseMs = Math.max(5_000, Math.trunc(Number(opts?.leaseMs ?? 90_000)));
    const leaseExpiresAt = new Date(nowMs + leaseMs).toISOString();
    const ownerPid =
      opts?.ownerPid === null
        ? null
        : Number.isInteger(opts?.ownerPid) && Number(opts.ownerPid) > 0
          ? Number(opts.ownerPid)
          : process.pid;

    const db = getDb();
    return runImmediateTransaction(db, () => {
      const res = db
        .prepare(`
          UPDATE google_form_batches
          SET ownerId = ?,
              ownerPid = ?,
              leaseExpiresAt = ?,
              heartbeatAt = ?,
              updatedAt = datetime('now','localtime')
          WHERE batchId = ?
            AND (ownerId = ? OR ownerId IS NULL)
        `)
        .run(cleanOwnerId, ownerPid, leaseExpiresAt, nowIso, cleanBatchId, cleanOwnerId);
      return res.changes === 1;
    });
  },

  releaseGoogleFormBatchLease(batchId: string, ownerId?: string): boolean {
    const cleanBatchId = String(batchId || "").trim();
    if (!cleanBatchId) return false;
    const cleanOwnerId =
      typeof ownerId === "string" && ownerId.trim() ? sanitizeGoogleFormText(ownerId, 160) : "";

    const db = getDb();
    return runImmediateTransaction(db, () => {
      const res = cleanOwnerId
        ? db
            .prepare(`
              UPDATE google_form_batches
              SET ownerId = NULL,
                  ownerPid = NULL,
                  leaseExpiresAt = NULL,
                  heartbeatAt = NULL,
                  updatedAt = datetime('now','localtime')
              WHERE batchId = ?
                AND ownerId = ?
            `)
            .run(cleanBatchId, cleanOwnerId)
        : db
            .prepare(`
              UPDATE google_form_batches
              SET ownerId = NULL,
                  ownerPid = NULL,
                  leaseExpiresAt = NULL,
                  heartbeatAt = NULL,
                  updatedAt = datetime('now','localtime')
              WHERE batchId = ?
            `)
            .run(cleanBatchId);
      return res.changes > 0;
    });
  },

  isBatchLeaseActive(batchId: string, nowMs = Date.now()): boolean {
    const cleanBatchId = String(batchId || "").trim();
    if (!cleanBatchId) return false;
    const db = getDb();
    const batch = db
      .prepare(`SELECT ownerId, ownerPid, leaseExpiresAt FROM google_form_batches WHERE batchId = ? LIMIT 1`)
      .get(cleanBatchId) as
      | Pick<GoogleFormBatchRecord, "ownerId" | "ownerPid" | "leaseExpiresAt">
      | undefined;
    return isGoogleFormBatchLeaseActive(batch, nowMs);
  },

  /**
   * Recovers orphaned `SUBMITTING` rows AND orphaned `RUNNING`/`APPROVED` batches (even when 0
   * `SUBMITTING` rows exist, e.g. crash between students or right after enqueue) after verifying
   * they are neither in-process active (`excludeBatchIds`/`excludeSubmissionUuids`) nor protected
   * by an active non-expired cross-process DB lease with an alive `ownerPid`.
   * Preserves partial unique duplicate locks and `outbound_dispatch_guard` watermarks for `SUBMITTING -> UNKNOWN`,
   * cancels leftover `PENDING` rows to `CANCELLED_NOT_STARTED`, clears stale lease fields, recomputes batch
   * status atomically, and releases the `requestKey` if the finalized batch becomes `CANCELLED` (0 started rows).
   */
  recoverOrphanedSubmittingSubmissions(opts?: {
    excludeSubmissionUuids?: string[];
    excludeBatchIds?: string[];
    submissionUuid?: string;
    note?: string;
    nowIso?: string;
  }): {
    recoveredSubmissions: GoogleFormSubmissionRecord[];
    cancelledPendingCount: number;
    updatedBatchIds: string[];
  } {
    const db = getDb();
    const targetUuid =
      typeof opts?.submissionUuid === "string" ? opts.submissionUuid.trim() : "";

    // Fast read-only short-circuit ONLY when BOTH 0 SUBMITTING rows AND 0 RUNNING/APPROVED batches exist.
    const anySubmitting = targetUuid
      ? db
          .prepare(
            `SELECT 1 FROM google_form_submissions WHERE submissionUuid = ? AND status = 'SUBMITTING' LIMIT 1`
          )
          .get(targetUuid)
      : db
          .prepare(`SELECT 1 FROM google_form_submissions WHERE status = 'SUBMITTING' LIMIT 1`)
          .get();

    const anyActiveBatch = targetUuid
      ? undefined
      : db
          .prepare(
            `SELECT 1 FROM google_form_batches WHERE status IN ('RUNNING', 'APPROVED') LIMIT 1`
          )
          .get();

    if (!anySubmitting && !anyActiveBatch) {
      return { recoveredSubmissions: [], cancelledPendingCount: 0, updatedBatchIds: [] };
    }

    const excludeUuidSet = new Set(
      (opts?.excludeSubmissionUuids ?? []).map((u) => String(u || "").trim()).filter(Boolean)
    );
    const excludeBatchSet = new Set(
      (opts?.excludeBatchIds ?? []).map((b) => String(b || "").trim()).filter(Boolean)
    );
    const nowIso =
      typeof opts?.nowIso === "string" && opts.nowIso.trim()
        ? opts.nowIso.trim()
        : new Date().toISOString();
    const parsedNow = Date.parse(nowIso);
    const nowMs = Number.isFinite(parsedNow) ? parsedNow : Date.now();
    const extraNote =
      typeof opts?.note === "string" && opts.note.trim()
        ? sanitizeGoogleFormText(opts.note, 500)
        : "";

    return runImmediateTransaction(db, () => {
      const batchCache = new Map<string, GoogleFormBatchRecord | null>();
      const getBatchCached = (bId: string): GoogleFormBatchRecord | null => {
        if (batchCache.has(bId)) return batchCache.get(bId) ?? null;
        const rec =
          (db
            .prepare(`SELECT * FROM google_form_batches WHERE batchId = ? LIMIT 1`)
            .get(bId) as GoogleFormBatchRecord | undefined) ?? null;
        batchCache.set(bId, rec);
        return rec;
      };

      const submittingCandidates = (
        targetUuid
          ? db
              .prepare(
                `SELECT * FROM google_form_submissions WHERE submissionUuid = ? AND status = 'SUBMITTING' ORDER BY id ASC`
              )
              .all(targetUuid)
          : db
              .prepare(
                `SELECT * FROM google_form_submissions WHERE status = 'SUBMITTING' ORDER BY id ASC`
              )
              .all()
      ) as GoogleFormSubmissionRecord[];

      const activeBatchCandidates = targetUuid
        ? []
        : (db
            .prepare(
              `SELECT * FROM google_form_batches WHERE status IN ('RUNNING', 'APPROVED') ORDER BY rowid ASC`
            )
            .all() as GoogleFormBatchRecord[]);

      for (const b of activeBatchCandidates) {
        batchCache.set(b.batchId, b);
      }

      const batchesWithExcludedUuid = new Set<string>();
      for (const row of submittingCandidates) {
        if (excludeUuidSet.has(row.submissionUuid)) {
          batchesWithExcludedUuid.add(row.batchId);
        }
      }

      const isBatchProtected = (bId: string): boolean => {
        if (excludeBatchSet.has(bId) || batchesWithExcludedUuid.has(bId)) {
          return true;
        }
        const batchRec = getBatchCached(bId);
        if (batchRec && isGoogleFormBatchLeaseActive(batchRec, nowMs)) {
          return true;
        }
        return false;
      };

      const baseRecoveryMsg =
        "[RECOVERY_ORPHANED_SUBMITTING] Tiến trình gửi Form trước đó đã dừng đột ngột khi đang gửi. Đã tự động chuyển sang UNKNOWN và giữ khóa chống nộp trùng để giáo viên đối chiếu thủ công.";
      const recoveryLine = extraNote
        ? `${baseRecoveryMsg} [Ghi chú]: ${extraNote}`
        : baseRecoveryMsg;

      const recoveredUuids: string[] = [];
      const affectedBatchIds = new Set<string>();

      const updateRowStmt = db.prepare(`
        UPDATE google_form_submissions
        SET status = 'UNKNOWN',
            message = ?,
            updatedAt = datetime('now','localtime')
        WHERE submissionUuid = ?
          AND status = 'SUBMITTING'
      `);

      for (const row of submittingCandidates) {
        if (excludeUuidSet.has(row.submissionUuid) || isBatchProtected(row.batchId)) {
          continue;
        }
        const nextMessage = row.message
          ? `${row.message}\n${recoveryLine}`.slice(0, 1500)
          : recoveryLine.slice(0, 1500);
        const res = updateRowStmt.run(nextMessage, row.submissionUuid);
        if (res.changes === 1) {
          recoveredUuids.push(row.submissionUuid);
          affectedBatchIds.add(row.batchId);
        }
      }

      // Include orphaned RUNNING/APPROVED batches even when 0 SUBMITTING rows existed (#8)
      for (const batch of activeBatchCandidates) {
        if (!isBatchProtected(batch.batchId)) {
          affectedBatchIds.add(batch.batchId);
        }
      }

      if (recoveredUuids.length === 0 && affectedBatchIds.size === 0) {
        return { recoveredSubmissions: [], cancelledPendingCount: 0, updatedBatchIds: [] };
      }

      let cancelledPendingCount = 0;
      const updatedBatchIds: string[] = [];
      const cancelPendingReason =
        "[RECOVERY_ORPHANED_BATCH] Lô nộp Form trước đó đã dừng đột ngột trước khi bắt đầu dòng này.";

      for (const batchId of affectedBatchIds) {
        const remainingSubmitting = db
          .prepare(
            `SELECT COUNT(*) AS cnt FROM google_form_submissions WHERE batchId = ? AND status = 'SUBMITTING'`
          )
          .get(batchId) as { cnt?: number } | undefined;
        const stillHasSubmitting = Number(remainingSubmitting?.cnt ?? 0) > 0;
        const batchProtected = isBatchProtected(batchId);

        if (!stillHasSubmitting && !batchProtected) {
          const cancelRes = db
            .prepare(`
              UPDATE google_form_submissions
              SET status = 'CANCELLED_NOT_STARTED',
                  message = ?,
                  updatedAt = datetime('now','localtime')
              WHERE batchId = ?
                AND status = 'PENDING'
            `)
            .run(cancelPendingReason, batchId);
          cancelledPendingCount += cancelRes.changes;
        }

        const batchSubs = db
          .prepare(`SELECT status FROM google_form_submissions WHERE batchId = ? ORDER BY id ASC`)
          .all(batchId) as Array<{ status: GoogleFormSubmissionStatus }>;
        const completedRows = batchSubs.filter(
          (s) => s.status !== "PENDING" && s.status !== "SUBMITTING"
        ).length;

        const batchRecord = getBatchCached(batchId);
        if (batchRecord) {
          if (!stillHasSubmitting && !batchProtected) {
            const nextStatus = computeGoogleFormBatchStatusFromRows(batchSubs);
            db.prepare(`
              UPDATE google_form_batches
              SET status = ?,
                  completedRows = ?,
                  finishedAt = COALESCE(finishedAt, ?),
                  ownerId = NULL,
                  ownerPid = NULL,
                  leaseExpiresAt = NULL,
                  heartbeatAt = NULL,
                  updatedAt = datetime('now','localtime')
              WHERE batchId = ?
            `).run(nextStatus, completedRows, nowIso, batchId);
            updatedBatchIds.push(batchId);

            // Release requestKey cleanly inside the same transaction if batch ended CANCELLED (0 started rows)
            if (nextStatus === "CANCELLED") {
              const protectedRow = db
                .prepare(
                  `SELECT COUNT(*) AS cnt FROM google_form_submissions
                   WHERE batchId = ?
                     AND status IN ('PENDING', 'SUBMITTING', 'SUCCESS', 'UNKNOWN', 'SIMULATED', 'DRY_RUN_OK')`
                )
                .get(batchId) as { cnt?: number } | undefined;
              if (Number(protectedRow?.cnt ?? 0) === 0) {
                db.prepare(`DELETE FROM google_form_request_keys WHERE batchId = ?`).run(batchId);
              }
            }
          } else {
            db.prepare(`
              UPDATE google_form_batches
              SET completedRows = ?,
                  updatedAt = datetime('now','localtime')
              WHERE batchId = ?
            `).run(completedRows, batchId);
            updatedBatchIds.push(batchId);
          }
        }
      }

      const recoveredSubmissions = recoveredUuids
        .map(
          (u) =>
            db
              .prepare(`SELECT * FROM google_form_submissions WHERE submissionUuid = ? LIMIT 1`)
              .get(u) as GoogleFormSubmissionRecord | undefined
        )
        .filter((r): r is GoogleFormSubmissionRecord => r !== undefined);

      return {
        recoveredSubmissions,
        cancelledPendingCount,
        updatedBatchIds,
      };
    });
  },
};

// ==========================================
// 27. STUDENT PROGRESS AI SUMMARIES CACHE (v3.9.75)
// ==========================================

export interface StudentProgressAiSummaryRecord {
  teacherScopeKey: string;
  classId: string;
  studentId: string;
  upToSessionNumber: number;
  templateVersion: string;
  historyFingerprint: string;
  excerptHash: string;
  summaryJson: string;
  updatedAt: string;
}

export interface StudentProgressAiSummaryUpsertInput {
  teacherScopeKey: string;
  classId: string;
  studentId: string;
  upToSessionNumber: number;
  templateVersion: string;
  historyFingerprint: string;
  excerptHash: string;
  summaryJson: string;
  updatedAt?: string;
}

function normalizeProgressSessionCutoff(raw: number): number {
  const n = Math.trunc(Number(raw));
  if (!Number.isFinite(n) || n < 1 || n > 14) {
    throw new Error(
      `[studentProgressSummaryRepo] upToSessionNumber phải là số nguyên từ 1 đến 14 (nhận: ${String(raw)}).`
    );
  }
  return n;
}

export const studentProgressSummaryRepo = {
  findOne(
    teacherScopeKey: string,
    classId: string,
    studentId: string,
    upToSessionNumber: number
  ): StudentProgressAiSummaryRecord | undefined {
    const scopeKey = String(teacherScopeKey || "").trim();
    const normClassId = String(classId || "").trim().toUpperCase();
    const normStudentId = String(studentId || "").trim();
    if (!scopeKey || !normClassId || !normStudentId) return undefined;
    const cutoff = Math.trunc(Number(upToSessionNumber));
    if (!Number.isFinite(cutoff) || cutoff < 1 || cutoff > 14) return undefined;

    const db = getDb();
    return db
      .prepare(
        `SELECT teacherScopeKey, classId, studentId, upToSessionNumber,
                templateVersion, historyFingerprint, excerptHash, summaryJson, updatedAt
         FROM student_progress_ai_summaries
         WHERE teacherScopeKey = ?
           AND classId = ?
           AND studentId = ?
           AND upToSessionNumber = ?
         LIMIT 1`
      )
      .get(scopeKey, normClassId, normStudentId, cutoff) as
      | StudentProgressAiSummaryRecord
      | undefined;
  },

  upsert(record: StudentProgressAiSummaryUpsertInput): StudentProgressAiSummaryRecord {
    const scopeKey = String(record?.teacherScopeKey || "").trim();
    const normClassId = String(record?.classId || "").trim().toUpperCase();
    const normStudentId = String(record?.studentId || "").trim();
    const cutoff = normalizeProgressSessionCutoff(record?.upToSessionNumber);
    const templateVersion = String(record?.templateVersion || "").trim();
    const historyFingerprint = String(record?.historyFingerprint || "").trim();
    const excerptHash = String(record?.excerptHash || "").trim();
    const summaryJson = String(record?.summaryJson || "");
    const updatedAt =
      typeof record?.updatedAt === "string" && record.updatedAt.trim()
        ? record.updatedAt.trim()
        : new Date().toISOString();

    if (!scopeKey || !normClassId || !normStudentId || !templateVersion || !historyFingerprint || !excerptHash) {
      throw new Error(
        "[studentProgressSummaryRepo] Thiếu khóa định danh bắt buộc khi lưu cache phân tích tiến bộ."
      );
    }

    const db = getDb();
    db.prepare(
      `INSERT INTO student_progress_ai_summaries (
         teacherScopeKey, classId, studentId, upToSessionNumber,
         templateVersion, historyFingerprint, excerptHash, summaryJson, updatedAt
       )
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(teacherScopeKey, classId, studentId, upToSessionNumber) DO UPDATE SET
         templateVersion = excluded.templateVersion,
         historyFingerprint = excluded.historyFingerprint,
         excerptHash = excluded.excerptHash,
         summaryJson = excluded.summaryJson,
         updatedAt = excluded.updatedAt`
    ).run(
      scopeKey,
      normClassId,
      normStudentId,
      cutoff,
      templateVersion,
      historyFingerprint,
      excerptHash,
      summaryJson,
      updatedAt
    );

    return {
      teacherScopeKey: scopeKey,
      classId: normClassId,
      studentId: normStudentId,
      upToSessionNumber: cutoff,
      templateVersion,
      historyFingerprint,
      excerptHash,
      summaryJson,
      updatedAt,
    };
  },

  deleteByStudent(
    classId: string,
    studentId: string,
    teacherScopeKey?: string
  ): number {
    const normClassId = String(classId || "").trim().toUpperCase();
    const normStudentId = String(studentId || "").trim();
    if (!normClassId || !normStudentId) return 0;

    const db = getDb();
    const scopeKey = typeof teacherScopeKey === "string" ? teacherScopeKey.trim() : "";
    if (scopeKey) {
      const res = db
        .prepare(
          `DELETE FROM student_progress_ai_summaries
           WHERE teacherScopeKey = ? AND classId = ? AND studentId = ?`
        )
        .run(scopeKey, normClassId, normStudentId);
      return Number(res.changes || 0);
    }
    const res = db
      .prepare(
        `DELETE FROM student_progress_ai_summaries
         WHERE classId = ? AND studentId = ?`
      )
      .run(normClassId, normStudentId);
    return Number(res.changes || 0);
  },

  deleteByClass(classId: string, teacherScopeKey?: string): number {
    const normClassId = String(classId || "").trim().toUpperCase();
    if (!normClassId) return 0;

    const db = getDb();
    const scopeKey = typeof teacherScopeKey === "string" ? teacherScopeKey.trim() : "";
    if (scopeKey) {
      const res = db
        .prepare(
          `DELETE FROM student_progress_ai_summaries
           WHERE teacherScopeKey = ? AND classId = ?`
        )
        .run(scopeKey, normClassId);
      return Number(res.changes || 0);
    }
    const res = db
      .prepare(`DELETE FROM student_progress_ai_summaries WHERE classId = ?`)
      .run(normClassId);
    return Number(res.changes || 0);
  },
};


