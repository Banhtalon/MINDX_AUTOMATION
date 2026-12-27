import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import nodemailer from "nodemailer";
import type {
  AdminEmailMessageInput,
  AdminEmailTransport,
  AdminEmailTransportResult,
} from "../src/lib/admin-center/admin-email-service";

const REPO_ROOT = process.cwd();
const REAL_DATA_DIR = path.join(REPO_ROOT, "data");

function snapshotRealDataHashes(): Map<string, string> {
  const map = new Map<string, string>();
  const walk = (dir: string) => {
    if (!fs.existsSync(dir)) return;
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(full);
      } else if (entry.isFile()) {
        const hash = crypto
          .createHash("sha256")
          .update(fs.readFileSync(full))
          .digest("hex");
        map.set(path.relative(REPO_ROOT, full), hash);
      }
    }
  };
  walk(REAL_DATA_DIR);
  return map;
}

const realDataBefore = snapshotRealDataHashes();
const realDbExistedBefore = fs.existsSync(path.join(REAL_DATA_DIR, "mindx_bot.db"));

// Isolate 100% into os.tmpdir() BEFORE importing app modules!
const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "mindx-email-2b-test-"));
const tempDataDir = path.join(tempRoot, "data");
const tempDbPath = path.join(tempDataDir, "mindx_bot.db");
fs.mkdirSync(path.join(tempDataDir, "config"), { recursive: true });

process.env.ALLOWED_LOCAL_DIRS = tempRoot;
process.env.MINDX_DATA_DIR = tempDataDir;
process.env.MINDX_DB_PATH = tempDbPath;
process.env.MINDX_DISABLE_SCHEDULER = "1";
(process.env as Record<string, string | undefined>).NODE_ENV = "test";
process.env.ADMIN_CENTER_CODE = "205ALHP";

function setSmtpEnv(opts: {
  host?: string;
  port?: string;
  username?: string;
  password?: string;
  from?: string;
  useTls?: string;
  trialTo?: string;
  managerAllowlist?: string;
}) {
  const setOrDel = (k: string, v: string | undefined) => {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  };
  setOrDel("SMTP_HOST", opts.host);
  setOrDel("SMTP_PORT", opts.port);
  setOrDel("SMTP_USERNAME", opts.username);
  setOrDel("SMTP_PASSWORD", opts.password);
  setOrDel("SMTP_FROM", opts.from);
  setOrDel("SMTP_USE_TLS", opts.useTls);
  setOrDel("ADMIN_EMAIL_TRIAL_TO", opts.trialTo);
  setOrDel("ADMIN_EMAIL_MANAGER_ALLOWLIST", opts.managerAllowlist);
}

function makeLocalJsonRequest(
  urlPath: string,
  body: Record<string, unknown>,
  headersOverride?: Record<string, string>
): Request {
  return new Request(`http://127.0.0.1:3000${urlPath}`, {
    method: "POST",
    headers: {
      host: "127.0.0.1:3000",
      origin: "http://127.0.0.1:3000",
      "content-type": "application/json",
      ...(headersOverride || {}),
    },
    body: JSON.stringify(body),
  });
}

function makeLocalGetRequest(
  urlPath: string,
  headersOverride?: Record<string, string>
): Request {
  return new Request(`http://127.0.0.1:3000${urlPath}`, {
    method: "GET",
    headers: {
      host: "127.0.0.1:3000",
      ...(headersOverride || {}),
    },
  });
}

async function runTests() {
  const { getDynamicSmtpAndEmailConfig } = await import("../src/lib/config");
  const { adminCenterRepo, getDb } = await import("../src/lib/db/sqlite");
  const {
    initializeOutboundDispatchGuard,
    lockOutboundDispatchForRestore,
    reconcileAndUnlockOutboundDispatch,
    readOutboundDispatchGuard,
    resolveOutboundDispatchGuardPath,
  } = await import("../src/lib/db/sqlite-backup");
  const {
    ADMIN_REPORT_RULE_VERSION,
    buildImmutableSnapshotPayload,
  } = await import("../src/lib/admin-center/admin-report-builder");
  const {
    AdminEmailServiceError,
    buildBatchTeacherEmailPreview,
    buildManagerReportEmailPreview,
    buildNodemailerTransportOptions,
    buildTeacherEmailPreview,
    reconcileAdminEmailAudit,
    sendBatchTeacherReminderEmails,
    sendManagerReportEmail,
    sendTeacherReminderEmail,
    sha256Hex,
    toAdminEmailErrorResponsePayload,
  } = await import("../src/lib/admin-center/admin-email-service");

  const teacherPreviewRoute = await import(
    "../src/app/api/admin-center/email/teacher-preview/route"
  );
  const teacherSendRoute = await import(
    "../src/app/api/admin-center/email/teacher-send/route"
  );
  const batchPreviewRoute = await import(
    "../src/app/api/admin-center/email/batch-preview/route"
  );
  const batchSendRoute = await import(
    "../src/app/api/admin-center/email/batch-send/route"
  );
  const managerPreviewRoute = await import(
    "../src/app/api/admin-center/email/manager-preview/route"
  );
  const managerSendRoute = await import(
    "../src/app/api/admin-center/email/manager-send/route"
  );
  const reconcileRoute = await import(
    "../src/app/api/admin-center/email/reconcile/route"
  );
  const dbBackupRoute = await import("../src/app/api/system/db-backup/route");
  const { redactEmailAddresses } = await import("../src/lib/security/secret-redactor");
  const { taskQueue } = await import("../src/lib/queue/task-queue");

  const CENTER = "205ALHP";
  let passedCount = 0;

  const testCase = async (name: string, fn: () => Promise<void> | void) => {
    await fn();
    passedCount += 1;
    console.log(`PASS [${passedCount}]: ${name}`);
  };

  // Initialize DB & outbound_dispatch_guard
  getDb();
  initializeOutboundDispatchGuard({
    initializedBy: "test-suite",
    confirmInitialized: true,
  });

  // Seed teacher directory (6 Tier-1 verified + 1 Tier-2 username verified + 1 unconfirmed Tier-3 + 2 duplicate-name conflicted)
  const directoryEntries = [
    {
      lmsTeacherId: "t-01",
      fullName: "Nguyễn Văn An",
      username: "annv",
      workEmail: "an.nv@mindx.edu.vn",
      isActive: true,
    },
    {
      lmsTeacherId: "t-02",
      fullName: "Trần Thị Bình",
      username: "binhtt",
      workEmail: "binh.tt@mindx.edu.vn",
      isActive: true,
    },
    {
      lmsTeacherId: "t-03",
      fullName: "Lê Minh Cường",
      username: "cuonglm",
      workEmail: "cuong.lm@mindx.edu.vn",
      isActive: true,
    },
    {
      lmsTeacherId: "t-04",
      fullName: "Phạm Thu Dung",
      username: "dungpt",
      workEmail: "dung.pt@mindx.edu.vn",
      isActive: true,
    },
    {
      lmsTeacherId: "t-05",
      fullName: "Hoàng Gia Huy",
      username: "huyhg",
      workEmail: "huy.hg@mindx.edu.vn",
      isActive: true,
    },
    {
      lmsTeacherId: "t-06",
      fullName: "Vũ Ngọc Khánh",
      username: "khanhvn",
      workEmail: "khanh.vn@mindx.edu.vn",
      isActive: true,
    },
    {
      lmsTeacherId: "t-tier2-user",
      fullName: "Lê Thu Hà",
      username: "halethu",
      workEmail: "ha.lt@mindx.edu.vn",
      isActive: true,
    },
    {
      lmsTeacherId: "t-tier3",
      fullName: "Đặng Quốc Minh",
      username: "minhdq",
      workEmail: "minh.dq@mindx.edu.vn",
      isActive: true,
    },
    {
      lmsTeacherId: "t-dup-1",
      fullName: "Trần Hà",
      username: "hatran1",
      workEmail: "ha1@mindx.edu.vn",
      isActive: true,
    },
    {
      lmsTeacherId: "t-dup-2",
      fullName: "Trần Hà",
      username: "hatran2",
      workEmail: "ha2@mindx.edu.vn",
      isActive: true,
    },
  ];
  adminCenterRepo.replaceTeacherDirectory(CENTER, "dir-run-1", directoryEntries, {
    directoryComplete: true,
  });

  // Helper to seed operational class rows + locked immutable snapshot
  const buildFixtureClassDtos = () => {
    const baseWeekly = (overrides: Record<string, unknown>) => ({
      evaluatedSessionNumber: 5,
      evaluatedSessionDate: "2026-12-25",
      attendanceStatus: "COMPLETED" as const,
      presentCount: 10,
      absentCount: 0,
      unmarkedCount: 0,
      hasSummaryAndHomework: true,
      commentedPresentCount: 10,
      missingCommentStudentNames: [] as string[],
      zaloStatus: "Đã hoàn thành",
      zaloDeadline: "",
      isZaloLateOrMissing: false,
      lmsCheckStatus: "Đã hoàn thành",
      lmsDeadline: "",
      isLmsLateOrMissing: false,
      checkIssueNote: "QC_NOTE_SECRET_XYZ",
      checkTeacherNote: "TEACHER_NOTE_SECRET_ABC",
      checkpointAlert: null,
      zaloChannelState: "DONE" as const,
      lmsChannelState: "DONE" as const,
      bcnbWeekVerified: true,
      ...overrides,
    });

    const emptyBtvn = {
      applicable: true,
      latestHomeworkSessionNumber: 4,
      submittedCount: 10,
      expectedCount: 10,
      submissionRatePercent: 100,
      lowSubmissionWarning: false,
      ungradedCellsCount: 0,
      ungradedSessions: [] as number[],
      gradedCellsCount: 10,
      redoCellsCount: 0,
      notSubmittedCellsCount: 0,
      teachingDeclaredBtvnSessions: [4],
      teachingScoredCellsCount: 10,
      isOutOfSyncWithTeaching: false,
      syncSeverity: "NONE" as const,
    };

    const emptySpck = {
      applicable: false,
      slots: {
        "12": {
          sessionNumber: 12 as const,
          sessionOccurred: false,
          requiredCount: 0,
          uploadedCount: 0,
          commentedCount: 0,
          missingUploadStudents: [],
          missingImageOrLinkStudents: [],
          missingTeacherCommentStudents: [],
        },
        "13": {
          sessionNumber: 13 as const,
          sessionOccurred: false,
          requiredCount: 0,
          uploadedCount: 0,
          commentedCount: 0,
          missingUploadStudents: [],
          missingImageOrLinkStudents: [],
          missingTeacherCommentStudents: [],
        },
        "14": {
          sessionNumber: 14 as const,
          sessionOccurred: false,
          requiredCount: 0,
          uploadedCount: 0,
          commentedCount: 0,
          missingUploadStudents: [],
          missingImageOrLinkStudents: [],
          missingTeacherCommentStudents: [],
        },
      },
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

    const emptyTasks = {
      eligibleGt9: false,
      hasProject: false,
      projectId: null,
      projectName: "",
      startDate: "2026-11-01",
      endDate: "2027-02-01",
      taskCount: 0,
      totalWeightPercent: 0,
      assignedStudentCount: 0,
      averageProgressPercent: 0,
      targetProgressPercent: 0,
      taskStatus: "NOT_ELIGIBLE" as const,
    };

    return [
      {
        classCode: "VT-C4K-JSB01",
        centerCode: CENTER,
        lmsClassId: "cls-01",
        courseName: "JS Basic",
        blockType: "CODING" as const,
        isMakeupClass: false,
        status: "Running",
        startDate: "2026-11-01",
        endDate: "2027-02-01",
        currentSessionNumber: 5,
        currentSessionDate: "2026-12-25",
        timeSlot: "T7 18:00",
        mainTeacher: "Nguyễn Văn An",
        mainTeacherId: "t-01",
        mainTeacherUsername: "annv",
        assistantTeacher: "",
        specialEvent: "",
        activeStudentCount: 10,
        teachingStudentCount: 10,
        weeklyOps: baseWeekly({
          evaluatedSessionNumber: 5,
          evaluatedSessionTeacher: "Nguyễn Văn An",
          evaluatedSessionTeacherId: "t-01",
          evaluatedSessionTeacherPresence: "PRESENT",
          missingCommentStudentNames: ["Nguyễn Bảo Nam", "Trần Minh Khôi"],
          zaloChannelState: "OVERDUE",
          isZaloLateOrMissing: true,
          zaloStatus: "Quá hạn",
          zaloDeadline: "18:00 25/12/2026",
          checkpointAlert: {
            milestone: "CP1",
            sessionNumber: 5,
            missingScoreCount: 2,
            missingStudentNames: ["Nguyễn Bảo Nam", "Trần Minh Khôi"],
            message: "Nguyễn Bảo Nam, Trần Minh Khôi chưa có điểm CP1",
            responsibleTeacherName: "Nguyễn Văn An",
            responsibleTeacherId: "t-01",
            responsibleTeacherRole: "MAIN",
            responsibleTeacherPresence: "PRESENT",
          },
        }),
        btvnSummary: emptyBtvn,
        spckAudit: emptySpck,
        spckTasks: emptyTasks,
        earlyWarnings: [
          {
            type: "MAKEUP_DEBT" as const,
            severity: "MEDIUM" as const,
            studentName: "Nguyễn Bảo Nam",
            detail: "Nguyễn Bảo Nam nợ học bù",
          },
        ],
        btvnSyncStatus: "VERIFIED" as const,
        btvnSyncedAt: null,
        btvnLastError: null,
        spckTasksSyncStatus: "IDLE" as const,
        spckTasksSyncedAt: null,
        spckTasksLastError: null,
        lastScannedAt: "2026-12-26T08:00:00.000Z",
        lastError: null,
        lmsCommentsUrl: "https://lms.mindx.edu.vn/class/cls-01?tab=10",
        lmsHomeworkUrl: "https://lms.mindx.edu.vn/class/cls-01?tab=3",
        teachingScoreBoardUrl: "https://teachingmindx.top/diem-tong-ket.php?class_code=VT-C4K-JSB01",
        teachingStudentsUrl: "https://teachingmindx.top/hocsinh.php?class_code=VT-C4K-JSB01",
        teachingProgressUrl: "https://teachingmindx.top/duan_tiendo_hocsinh.php?class_code=VT-C4K-JSB01",
        bcnbWeekVerified: true,
      },
      {
        classCode: "VT-C4K-JSB02",
        centerCode: CENTER,
        lmsClassId: "cls-02",
        courseName: "JS Basic",
        blockType: "CODING" as const,
        isMakeupClass: false,
        status: "Running",
        startDate: "2026-11-01",
        endDate: "2027-02-01",
        currentSessionNumber: 4,
        currentSessionDate: "2026-12-25",
        timeSlot: "T7 18:00",
        mainTeacher: "Trần Thị Bình",
        mainTeacherId: "t-02",
        mainTeacherUsername: "binhtt",
        assistantTeacher: "",
        specialEvent: "",
        activeStudentCount: 8,
        teachingStudentCount: 8,
        weeklyOps: baseWeekly({
          evaluatedSessionNumber: 4,
          evaluatedSessionTeacher: "Trần Thị Bình",
          evaluatedSessionTeacherId: "t-02",
          evaluatedSessionTeacherPresence: "PRESENT",
          attendanceStatus: "NOT_MARKED",
          unmarkedCount: 8,
        }),
        btvnSummary: emptyBtvn,
        spckAudit: emptySpck,
        spckTasks: emptyTasks,
        earlyWarnings: [],
        btvnSyncStatus: "VERIFIED" as const,
        btvnSyncedAt: null,
        btvnLastError: null,
        spckTasksSyncStatus: "IDLE" as const,
        spckTasksSyncedAt: null,
        spckTasksLastError: null,
        lastScannedAt: "2026-12-26T08:00:00.000Z",
        lastError: null,
        lmsCommentsUrl: "https://lms.mindx.edu.vn/class/cls-02?tab=10",
        lmsHomeworkUrl: "https://lms.mindx.edu.vn/class/cls-02?tab=3",
        teachingScoreBoardUrl: "https://teachingmindx.top/diem-tong-ket.php?class_code=VT-C4K-JSB02",
        teachingStudentsUrl: "https://teachingmindx.top/hocsinh.php?class_code=VT-C4K-JSB02",
        teachingProgressUrl: "https://teachingmindx.top/duan_tiendo_hocsinh.php?class_code=VT-C4K-JSB02",
        bcnbWeekVerified: true,
      },
      {
        classCode: "VT-C4K-JSB03",
        centerCode: CENTER,
        lmsClassId: "cls-03",
        courseName: "JS Basic",
        blockType: "CODING" as const,
        isMakeupClass: false,
        status: "Running",
        startDate: "2026-11-01",
        endDate: "2027-02-01",
        currentSessionNumber: 6,
        currentSessionDate: "2026-12-25",
        timeSlot: "CN 09:00",
        mainTeacher: "Lê Minh Cường",
        mainTeacherId: "t-03",
        mainTeacherUsername: "cuonglm",
        assistantTeacher: "",
        specialEvent: "",
        activeStudentCount: 9,
        teachingStudentCount: 9,
        weeklyOps: baseWeekly({
          evaluatedSessionNumber: 6,
          evaluatedSessionTeacher: "Lê Minh Cường",
          evaluatedSessionTeacherId: "t-03",
          evaluatedSessionTeacherPresence: "PRESENT",
          hasSummaryAndHomework: false,
        }),
        btvnSummary: emptyBtvn,
        spckAudit: emptySpck,
        spckTasks: emptyTasks,
        earlyWarnings: [],
        btvnSyncStatus: "VERIFIED" as const,
        btvnSyncedAt: null,
        btvnLastError: null,
        spckTasksSyncStatus: "IDLE" as const,
        spckTasksSyncedAt: null,
        spckTasksLastError: null,
        lastScannedAt: "2026-12-26T08:00:00.000Z",
        lastError: null,
        lmsCommentsUrl: "https://lms.mindx.edu.vn/class/cls-03?tab=10",
        lmsHomeworkUrl: "https://lms.mindx.edu.vn/class/cls-03?tab=3",
        teachingScoreBoardUrl: "https://teachingmindx.top/diem-tong-ket.php?class_code=VT-C4K-JSB03",
        teachingStudentsUrl: "https://teachingmindx.top/hocsinh.php?class_code=VT-C4K-JSB03",
        teachingProgressUrl: "https://teachingmindx.top/duan_tiendo_hocsinh.php?class_code=VT-C4K-JSB03",
        bcnbWeekVerified: true,
      },
      {
        classCode: "VT-C4K-JSB04",
        centerCode: CENTER,
        lmsClassId: "cls-04",
        courseName: "JS Basic",
        blockType: "CODING" as const,
        isMakeupClass: false,
        status: "Running",
        startDate: "2026-11-01",
        endDate: "2027-02-01",
        currentSessionNumber: 3,
        currentSessionDate: "2026-12-25",
        timeSlot: "CN 14:00",
        mainTeacher: "Phạm Thu Dung",
        mainTeacherId: "t-04",
        mainTeacherUsername: "dungpt",
        assistantTeacher: "",
        specialEvent: "",
        activeStudentCount: 11,
        teachingStudentCount: 11,
        weeklyOps: baseWeekly({
          evaluatedSessionNumber: 3,
          evaluatedSessionTeacher: "Phạm Thu Dung",
          evaluatedSessionTeacherId: "t-04",
          evaluatedSessionTeacherPresence: "PRESENT",
          attendanceStatus: "NOT_MARKED",
          unmarkedCount: 11,
        }),
        btvnSummary: emptyBtvn,
        spckAudit: emptySpck,
        spckTasks: emptyTasks,
        earlyWarnings: [],
        btvnSyncStatus: "VERIFIED" as const,
        btvnSyncedAt: null,
        btvnLastError: null,
        spckTasksSyncStatus: "IDLE" as const,
        spckTasksSyncedAt: null,
        spckTasksLastError: null,
        lastScannedAt: "2026-12-26T08:00:00.000Z",
        lastError: null,
        lmsCommentsUrl: "https://lms.mindx.edu.vn/class/cls-04?tab=10",
        lmsHomeworkUrl: "https://lms.mindx.edu.vn/class/cls-04?tab=3",
        teachingScoreBoardUrl: "https://teachingmindx.top/diem-tong-ket.php?class_code=VT-C4K-JSB04",
        teachingStudentsUrl: "https://teachingmindx.top/hocsinh.php?class_code=VT-C4K-JSB04",
        teachingProgressUrl: "https://teachingmindx.top/duan_tiendo_hocsinh.php?class_code=VT-C4K-JSB04",
        bcnbWeekVerified: true,
      },
      {
        classCode: "VT-C4K-JSB05",
        centerCode: CENTER,
        lmsClassId: "cls-05",
        courseName: "JS Basic",
        blockType: "CODING" as const,
        isMakeupClass: false,
        status: "Running",
        startDate: "2026-11-01",
        endDate: "2027-02-01",
        currentSessionNumber: 7,
        currentSessionDate: "2026-12-25",
        timeSlot: "T6 18:00",
        mainTeacher: "Hoàng Gia Huy",
        mainTeacherId: "t-05",
        mainTeacherUsername: "huyhg",
        assistantTeacher: "",
        specialEvent: "",
        activeStudentCount: 10,
        teachingStudentCount: 10,
        weeklyOps: baseWeekly({
          evaluatedSessionNumber: 7,
          evaluatedSessionTeacher: "Hoàng Gia Huy",
          evaluatedSessionTeacherId: "t-05",
          evaluatedSessionTeacherPresence: "PRESENT",
          lmsChannelState: "OVERDUE",
          isLmsLateOrMissing: true,
          lmsDeadline: "20:00 25/12/2026",
        }),
        btvnSummary: emptyBtvn,
        spckAudit: emptySpck,
        spckTasks: emptyTasks,
        earlyWarnings: [],
        btvnSyncStatus: "VERIFIED" as const,
        btvnSyncedAt: null,
        btvnLastError: null,
        spckTasksSyncStatus: "IDLE" as const,
        spckTasksSyncedAt: null,
        spckTasksLastError: null,
        lastScannedAt: "2026-12-26T08:00:00.000Z",
        lastError: null,
        lmsCommentsUrl: "https://lms.mindx.edu.vn/class/cls-05?tab=10",
        lmsHomeworkUrl: "https://lms.mindx.edu.vn/class/cls-05?tab=3",
        teachingScoreBoardUrl: "https://teachingmindx.top/diem-tong-ket.php?class_code=VT-C4K-JSB05",
        teachingStudentsUrl: "https://teachingmindx.top/hocsinh.php?class_code=VT-C4K-JSB05",
        teachingProgressUrl: "https://teachingmindx.top/duan_tiendo_hocsinh.php?class_code=VT-C4K-JSB05",
        bcnbWeekVerified: true,
      },
      {
        // Formula injection payload inside classCode to verify OWASP CSV defense byte-for-byte!
        classCode: "=cmd|' /C calc'!A0",
        centerCode: CENTER,
        lmsClassId: "cls-06",
        courseName: "JS Basic",
        blockType: "CODING" as const,
        isMakeupClass: false,
        status: "Running",
        startDate: "2026-11-01",
        endDate: "2027-02-01",
        currentSessionNumber: 8,
        currentSessionDate: "2026-12-25",
        timeSlot: "T6 19:30",
        mainTeacher: "Vũ Ngọc Khánh",
        mainTeacherId: "t-06",
        mainTeacherUsername: "khanhvn",
        assistantTeacher: "",
        specialEvent: "",
        activeStudentCount: 10,
        teachingStudentCount: 10,
        weeklyOps: baseWeekly({
          evaluatedSessionNumber: 8,
          evaluatedSessionTeacher: "Vũ Ngọc Khánh",
          evaluatedSessionTeacherId: "t-06",
          evaluatedSessionTeacherPresence: "PRESENT",
          hasSummaryAndHomework: false,
        }),
        btvnSummary: {
          ...emptyBtvn,
          ungradedCellsCount: 3,
          ungradedSessions: [7],
        },
        spckAudit: emptySpck,
        spckTasks: emptyTasks,
        earlyWarnings: [],
        btvnSyncStatus: "VERIFIED" as const,
        btvnSyncedAt: null,
        btvnLastError: null,
        spckTasksSyncStatus: "IDLE" as const,
        spckTasksSyncedAt: null,
        spckTasksLastError: null,
        lastScannedAt: "2026-12-26T08:00:00.000Z",
        lastError: null,
        lmsCommentsUrl: "https://lms.mindx.edu.vn/class/cls-06?tab=10",
        lmsHomeworkUrl: "https://lms.mindx.edu.vn/class/cls-06?tab=3",
        teachingScoreBoardUrl: "https://teachingmindx.top/diem-tong-ket.php",
        teachingStudentsUrl: "https://teachingmindx.top/hocsinh.php",
        teachingProgressUrl: "https://teachingmindx.top/duan_tiendo_hocsinh.php",
        bcnbWeekVerified: true,
      },
      {
        // Unconfirmed Tier-3 name-only teacher (must be blocked/skipped in batch)
        classCode: "VT-C4K-TIER3",
        centerCode: CENTER,
        lmsClassId: "cls-07",
        courseName: "JS Basic",
        blockType: "CODING" as const,
        isMakeupClass: false,
        status: "Running",
        startDate: "2026-11-01",
        endDate: "2027-02-01",
        currentSessionNumber: 2,
        currentSessionDate: "2026-12-25",
        timeSlot: "T5 18:00",
        mainTeacher: "Đặng Quốc Minh",
        assistantTeacher: "",
        specialEvent: "",
        activeStudentCount: 8,
        teachingStudentCount: 8,
        weeklyOps: baseWeekly({
          evaluatedSessionNumber: 2,
          evaluatedSessionTeacher: "Đặng Quốc Minh",
          evaluatedSessionTeacherPresence: "PRESENT",
          hasSummaryAndHomework: false,
        }),
        btvnSummary: emptyBtvn,
        spckAudit: emptySpck,
        spckTasks: emptyTasks,
        earlyWarnings: [],
        btvnSyncStatus: "VERIFIED" as const,
        btvnSyncedAt: null,
        btvnLastError: null,
        spckTasksSyncStatus: "IDLE" as const,
        spckTasksSyncedAt: null,
        spckTasksLastError: null,
        lastScannedAt: "2026-12-26T08:00:00.000Z",
        lastError: null,
        lmsCommentsUrl: "https://lms.mindx.edu.vn/class/cls-07?tab=10",
        lmsHomeworkUrl: "https://lms.mindx.edu.vn/class/cls-07?tab=3",
        teachingScoreBoardUrl: "https://teachingmindx.top/diem-tong-ket.php?class_code=VT-C4K-TIER3",
        teachingStudentsUrl: "https://teachingmindx.top/hocsinh.php?class_code=VT-C4K-TIER3",
        teachingProgressUrl: "https://teachingmindx.top/duan_tiendo_hocsinh.php?class_code=VT-C4K-TIER3",
        bcnbWeekVerified: true,
      },
      {
        // Conflicted duplicate-name teacher ("Trần Hà" x2 in directory -> CONFLICT_REVIEW)
        classCode: "VT-C4K-CONF",
        centerCode: CENTER,
        lmsClassId: "cls-08",
        courseName: "JS Basic",
        blockType: "CODING" as const,
        isMakeupClass: false,
        status: "Running",
        startDate: "2026-11-01",
        endDate: "2027-02-01",
        currentSessionNumber: 2,
        currentSessionDate: "2026-12-25",
        timeSlot: "T5 19:30",
        mainTeacher: "Trần Hà",
        assistantTeacher: "",
        specialEvent: "",
        activeStudentCount: 8,
        teachingStudentCount: 8,
        weeklyOps: baseWeekly({
          evaluatedSessionNumber: 2,
          evaluatedSessionTeacher: "Trần Hà",
          evaluatedSessionTeacherPresence: "PRESENT",
          hasSummaryAndHomework: false,
        }),
        btvnSummary: emptyBtvn,
        spckAudit: emptySpck,
        spckTasks: emptyTasks,
        earlyWarnings: [],
        btvnSyncStatus: "VERIFIED" as const,
        btvnSyncedAt: null,
        btvnLastError: null,
        spckTasksSyncStatus: "IDLE" as const,
        spckTasksSyncedAt: null,
        spckTasksLastError: null,
        lastScannedAt: "2026-12-26T08:00:00.000Z",
        lastError: null,
        lmsCommentsUrl: "https://lms.mindx.edu.vn/class/cls-08?tab=10",
        lmsHomeworkUrl: "https://lms.mindx.edu.vn/class/cls-08?tab=3",
        teachingScoreBoardUrl: "https://teachingmindx.top/diem-tong-ket.php?class_code=VT-C4K-CONF",
        teachingStudentsUrl: "https://teachingmindx.top/hocsinh.php?class_code=VT-C4K-CONF",
        teachingProgressUrl: "https://teachingmindx.top/duan_tiendo_hocsinh.php?class_code=VT-C4K-CONF",
        bcnbWeekVerified: true,
      },
      {
        // Tier-2 VERIFIED_USERNAME teacher (no mainTeacherId, resolved uniquely via username 'halethu' -> canonical teacherKey 'id:t-tier2-user')
        classCode: "VT-C4K-TIER2",
        centerCode: CENTER,
        lmsClassId: "cls-09",
        courseName: "JS Basic",
        blockType: "CODING" as const,
        isMakeupClass: false,
        status: "Running",
        startDate: "2026-11-01",
        endDate: "2027-02-01",
        currentSessionNumber: 4,
        currentSessionDate: "2026-12-25",
        timeSlot: "T4 18:00",
        mainTeacher: "Lê Thu Hà",
        mainTeacherId: null,
        mainTeacherUsername: "halethu",
        assistantTeacher: "",
        specialEvent: "",
        activeStudentCount: 9,
        teachingStudentCount: 9,
        weeklyOps: baseWeekly({
          evaluatedSessionNumber: 4,
          evaluatedSessionTeacher: "Lê Thu Hà",
          evaluatedSessionTeacherId: null,
          evaluatedSessionTeacherUsername: "halethu",
          evaluatedSessionTeacherPresence: "PRESENT",
          hasSummaryAndHomework: false,
        }),
        btvnSummary: emptyBtvn,
        spckAudit: emptySpck,
        spckTasks: emptyTasks,
        earlyWarnings: [],
        btvnSyncStatus: "VERIFIED" as const,
        btvnSyncedAt: null,
        btvnLastError: null,
        spckTasksSyncStatus: "IDLE" as const,
        spckTasksSyncedAt: null,
        spckTasksLastError: null,
        lastScannedAt: "2026-12-26T08:00:00.000Z",
        lastError: null,
        lmsCommentsUrl: "https://lms.mindx.edu.vn/class/cls-09?tab=10",
        lmsHomeworkUrl: "https://lms.mindx.edu.vn/class/cls-09?tab=3",
        teachingScoreBoardUrl: "https://teachingmindx.top/diem-tong-ket.php?class_code=VT-C4K-TIER2",
        teachingStudentsUrl: "https://teachingmindx.top/hocsinh.php?class_code=VT-C4K-TIER2",
        teachingProgressUrl: "https://teachingmindx.top/duan_tiendo_hocsinh.php?class_code=VT-C4K-TIER2",
        bcnbWeekVerified: true,
      },
    ];
  };

  let snapCounter = 0;
  const seedClassesAndSnapshot = (classDtos = buildFixtureClassDtos()) => {
    for (const dto of classDtos) {
      const weeklyWithMeta = {
        ...dto.weeklyOps,
        _teacherMeta: {
          mainTeacherId: dto.mainTeacherId ?? null,
          mainTeacherUsername: dto.mainTeacherUsername ?? "",
        },
      };
      adminCenterRepo.upsertClass({
        classCode: dto.classCode,
        centerCode: dto.centerCode,
        lmsClassId: dto.lmsClassId,
        courseName: dto.courseName,
        blockType: dto.blockType,
        isMakeupClass: dto.isMakeupClass ? 1 : 0,
        status: dto.status,
        startDate: dto.startDate,
        endDate: dto.endDate,
        currentSessionNumber: dto.currentSessionNumber,
        currentSessionDate: dto.currentSessionDate,
        timeSlot: dto.timeSlot,
        mainTeacher: dto.mainTeacher,
        assistantTeacher: dto.assistantTeacher,
        specialEvent: dto.specialEvent,
        activeStudentCount: dto.activeStudentCount,
        teachingStudentCount: dto.teachingStudentCount,
        weeklyOpsJson: JSON.stringify(weeklyWithMeta),
        btvnSummaryJson: JSON.stringify(dto.btvnSummary),
        spckAuditJson: JSON.stringify(dto.spckAudit),
        spckTasksJson: JSON.stringify(dto.spckTasks),
        earlyWarningsJson: JSON.stringify(dto.earlyWarnings),
        lmsReportCardSnapshotJson: "{}",
        btvnSyncStatus: dto.btvnSyncStatus,
        btvnSyncedAt: dto.btvnSyncedAt,
        btvnLastError: dto.btvnLastError,
        spckTasksSyncStatus: dto.spckTasksSyncStatus,
        spckTasksSyncedAt: dto.spckTasksSyncedAt,
        spckTasksLastError: dto.spckTasksLastError,
        lastScannedAt: dto.lastScannedAt,
        lastError: dto.lastError,
      });
    }

    snapCounter += 1;
    const runId = `run_email_test_${snapCounter}`;
    const snapId = `snap_email_test_${snapCounter}`;
    const dir = adminCenterRepo.listTeacherDirectory(CENTER);
    const links = adminCenterRepo.listTeacherIdentityLinks(CENTER);

    adminCenterRepo.createScanRun({
      runId,
      centerCode: CENTER,
      scanScope: "ALL",
      status: "RUNNING",
      totalClasses: classDtos.length,
      scannedClasses: classDtos.length,
      failedClassesJson: "[]",
      summaryJson: JSON.stringify({ teacherDirectoryComplete: true }),
    });

    // Ensure snapshot createdAt is strictly >= operational updatedAt
    const snapCreatedAt = new Date(Date.now() + 2000).toISOString();
    const builtSnap = buildImmutableSnapshotPayload({
      snapshotId: snapId,
      runId,
      centerCode: CENTER,
      scanScope: "ALL",
      scanIncludeMakeup: true,
      ruleVersion: ADMIN_REPORT_RULE_VERSION,
      createdAt: snapCreatedAt,
      finishedAt: snapCreatedAt,
      sourceCompleteness: {
        lmsClassesComplete: true,
        lmsDetailsComplete: true,
        teachingScheduleVerified: true,
        bcnbCurrentWeekVerified: true,
        bcnbPrevWeekVerified: true,
        teacherDirectoryComplete: true,
      },
      classes: classDtos,
      directory: dir,
      directoryComplete: true,
      identityLinks: links,
    });

    adminCenterRepo.saveScanSnapshotWithRunCompletion({
      snapshotId: builtSnap.snapshotId,
      runId,
      centerCode: CENTER,
      scanScope: "ALL",
      scanIncludeMakeup: true,
      ruleVersion: builtSnap.ruleVersion,
      sourceCompletenessJson: JSON.stringify(builtSnap.sourceCompleteness),
      kpisJson: JSON.stringify(builtSnap.kpis),
      itemsJson: JSON.stringify(builtSnap.items),
      classesJson: JSON.stringify(builtSnap.classes),
      bcnbVerifiedAt: builtSnap.createdAt,
      totalClasses: classDtos.length,
      scannedClasses: classDtos.length,
      summaryJson: JSON.stringify({ teacherDirectoryComplete: true }),
      createdAt: snapCreatedAt,
      finishedAt: snapCreatedAt,
    });

    return builtSnap;
  };

  seedClassesAndSnapshot();

  // =========================================================================
  // T1: Real nodemailer.createTransport TLS vs mandatory STARTTLS & 4x4 password
  // =========================================================================
  await testCase("T1: Real nodemailer.createTransport TLS vs mandatory STARTTLS & 4x4 password", () => {
    // (a) Explicit TLS on port 465 with 4x4 Gmail App Password
    setSmtpEnv({
      host: "smtp.gmail.com",
      port: "465",
      username: "ops.mindx@gmail.com",
      password: "abcd efgh ijkl mnop",
      from: "MindX Ops <ops.mindx@gmail.com>",
      useTls: "tls",
    });
    const cfgTls = getDynamicSmtpAndEmailConfig();
    assert.equal(cfgTls.isConfigured, true);
    assert.equal(cfgTls.secure, true);
    assert.equal(cfgTls.requireTLS, false);
    assert.equal(cfgTls.ignoreTLS, false);
    assert.equal(cfgTls.password, "abcdefghijklmnop");
    assert.equal(cfgTls.rawPassword, "abcd efgh ijkl mnop");
    const optsTls = buildNodemailerTransportOptions(cfgTls);
    const realTlsTransport = nodemailer.createTransport(optsTls);
    const internalTlsOpts = (realTlsTransport.transporter as unknown as { options: Record<string, unknown> }).options;
    assert.equal(internalTlsOpts.secure, true);
    assert.equal(internalTlsOpts.requireTLS, false);
    realTlsTransport.close();

    // (b) Mandatory STARTTLS on port 587 with ordinary password containing spaces
    setSmtpEnv({
      host: "smtp.office365.com",
      port: "587",
      username: "ops@mindx.edu.vn",
      password: "my regular pass with spaces",
      from: "ops@mindx.edu.vn",
      useTls: "starttls",
    });
    const cfgStartTls = getDynamicSmtpAndEmailConfig();
    assert.equal(cfgStartTls.isConfigured, true);
    assert.equal(cfgStartTls.secure, false);
    assert.equal(cfgStartTls.requireTLS, true);
    assert.equal(cfgStartTls.ignoreTLS, false);
    assert.equal(cfgStartTls.password, "my regular pass with spaces");
    const realStartTlsTransport = nodemailer.createTransport(
      buildNodemailerTransportOptions(cfgStartTls)
    );
    const internalStartOpts = (realStartTlsTransport.transporter as unknown as { options: Record<string, unknown> }).options;
    assert.equal(internalStartOpts.secure, false);
    assert.equal(internalStartOpts.requireTLS, true);
    realStartTlsTransport.close();

    // (c) Disabled TLS on port 2525
    setSmtpEnv({
      host: "127.0.0.1",
      port: "2525",
      username: "localops",
      password: "local-secret-password",
      from: "ops@mindx.edu.vn",
      useTls: "false",
    });
    const cfgDisabled = getDynamicSmtpAndEmailConfig();
    assert.equal(cfgDisabled.isConfigured, true);
    assert.equal(cfgDisabled.secure, false);
    assert.equal(cfgDisabled.requireTLS, false);
    assert.equal(cfgDisabled.ignoreTLS, true);

    // (d) Placeholder rejection
    setSmtpEnv({
      host: "smtp.gmail.com",
      port: "587",
      username: "your_email@gmail.com",
      password: "your_smtp_password",
      useTls: "starttls",
    });
    const cfgPlaceholder = getDynamicSmtpAndEmailConfig();
    assert.equal(cfgPlaceholder.isConfigured, false);
  });

  // Set valid test SMTP config for subsequent tests
  setSmtpEnv({
    host: "smtp.test.mindx.local",
    port: "587",
    username: "ops@mindx.edu.vn",
    password: "abcd efgh ijkl mnop",
    from: "MindX Ops <ops@mindx.edu.vn>",
    useTls: "starttls",
    trialTo: "",
    managerAllowlist: "",
  });

  // =========================================================================
  // T2: Single Teacher Preview -> Send, 0 Student PII, Neutral NX Zalo, 0 Raw Emails in DB
  // =========================================================================
  let firstPreviewTokenForT1 = "";
  let firstPreviewDigestForT1 = "";
  const t0Iso = "2026-12-26T09:00:00.000Z";

  await testCase(
    "T2: Single teacher preview -> send (SENT_SMTP 'Máy chủ đã nhận'), 0 student PII, neutral NX Zalo wording, 0 raw emails in DB",
    async () => {
      // Reject client-supplied raw recipient email on route
      const badRes = await teacherPreviewRoute.POST(
        makeLocalJsonRequest("/api/admin-center/email/teacher-preview", {
          centerCode: CENTER,
          teacherKey: "id:t-01",
          recipientEmail: "attacker@evil.com",
        })
      );
      assert.equal(badRes.status, 400);
      const badJson = (await badRes.json()) as Record<string, unknown>;
      assert.equal(badJson.errorCode, "CLIENT_RECIPIENT_EMAIL_FORBIDDEN");

      // Valid preview via route
      const previewRes = await teacherPreviewRoute.POST(
        makeLocalJsonRequest("/api/admin-center/email/teacher-preview", {
          centerCode: CENTER,
          teacherKey: "id:t-01",
        })
      );
      assert.equal(previewRes.status, 200);
      const previewJson = (await previewRes.json()) as {
        success: boolean;
        preview: ReturnType<typeof buildTeacherEmailPreview>;
      };
      assert.equal(previewJson.success, true);
      const preview = previewJson.preview;
      assert.equal(preview.canSend, true);
      assert.ok(preview.previewToken.length >= 32);
      assert.match(preview.previewDigest, /^[a-f0-9]{64}$/);
      assert.equal(preview.manualGmailComposeUrl, null); // SMTP is configured!

      // STRICT 0-PII CHECK: zero student names, zero raw QC/teacher notes!
      const combinedText = `${preview.subject}\n${preview.textBody}\n${preview.htmlBody || ""}`;
      for (const forbidden of [
        "Nguyễn Bảo Nam",
        "Trần Minh Khôi",
        "QC_NOTE_SECRET_XYZ",
        "TEACHER_NOTE_SECRET_ABC",
        "an.nv@mindx.edu.vn", // raw email must NOT be in preview body or subject!
      ]) {
        assert.equal(
          combinedText.includes(forbidden),
          false,
          `Preview MUST NOT leak '${forbidden}'`
        );
      }

      // STRICT OPTION B NEUTRAL NX_ZALO_TEACHING WORDING CHECK
      assert.ok(
        preview.textBody.includes(
          "Teaching chưa ghi nhận nhận xét Zalo của lớp VT-C4K-JSB01 buổi 5, đã qua hạn (18:00 25/12/2026)"
        ),
        "Must use exact neutral Option B wording for NX_ZALO_TEACHING"
      );

      // Verify 0 raw emails stored in admin_email_preview_tokens
      const db = getDb();
      const tokenRows = db
        .prepare(`SELECT * FROM admin_email_preview_tokens`)
        .all() as Array<Record<string, unknown>>;
      assert.ok(tokenRows.length >= 1);
      for (const row of tokenRows) {
        const serialized = JSON.stringify(row);
        assert.equal(serialized.includes("an.nv@mindx.edu.vn"), false);
        assert.equal(serialized.includes(preview.previewToken), false); // only sha256 stored!
      }

      // Build explicit timestamped preview & send via mock transport
      const timedPreview = buildTeacherEmailPreview({
        centerCode: CENTER,
        teacherKey: "id:t-01",
        nowIso: t0Iso,
      });
      firstPreviewTokenForT1 = timedPreview.previewToken;
      firstPreviewDigestForT1 = timedPreview.previewDigest;

      const sentMessages: AdminEmailMessageInput[] = [];
      const mockTransport: AdminEmailTransport = {
        async sendMail(msg): Promise<AdminEmailTransportResult> {
          sentMessages.push(msg);
          return {
            accepted: [...msg.to],
            rejected: [],
            messageId: "<mock-t1@mindx.local>",
          };
        },
      };

      const sendResult = await sendTeacherReminderEmail({
        centerCode: CENTER,
        teacherKey: "id:t-01",
        previewToken: timedPreview.previewToken,
        expectedPreviewDigest: timedPreview.previewDigest,
        confirmSend: true,
        nowIso: t0Iso,
        transportOverride: mockTransport,
      });

      assert.equal(sendResult.success, true);
      assert.equal(sendResult.deliveryStatus, "SENT_SMTP");
      assert.equal(sendResult.deliveryStatusLabel, "Máy chủ đã nhận");
      assert.equal(sendResult.acceptedCount, 1);
      assert.equal(sendResult.rejectedCount, 0);
      assert.equal(sentMessages.length, 1);
      assert.deepEqual(sentMessages[0].to, ["an.nv@mindx.edu.vn"]);

      // Verify 0 raw emails in admin_email_audit_logs
      const auditRows = db
        .prepare(`SELECT * FROM admin_email_audit_logs`)
        .all() as Array<Record<string, unknown>>;
      assert.equal(auditRows.length, 1);
      assert.equal(JSON.stringify(auditRows).includes("an.nv@mindx.edu.vn"), false);
      assert.equal(auditRows[0].recipientSha256, sha256Hex("an.nv@mindx.edu.vn"));

      // Verify outbound_dispatch_guard watermark advanced
      const guardRead = readOutboundDispatchGuard();
      assert.equal(guardRead.status, "OK");
      assert.ok((guardRead.state?.watermarks.emailAuditCount || 0) >= 1);
      assert.ok((guardRead.state?.watermarks.emailAuditMaxId || 0) >= 1);
      assert.ok(Boolean(guardRead.state?.watermarks.emailLastDispatchedAt));
    }
  );

  // =========================================================================
  // T3: Single-use token replay (409), expired token (409), digest mismatch (409), missing confirmSend (400)
  // =========================================================================
  await testCase(
    "T3: Single-use token replay (409), expired token (409), digest mismatch (409), missing confirmSend (400)",
    async () => {
      let smtpCalls = 0;
      const neverCalledTransport: AdminEmailTransport = {
        async sendMail() {
          smtpCalls += 1;
          return { accepted: [], rejected: [] };
        },
      };

      // (a) Replay already-consumed token
      await assert.rejects(
        () =>
          sendTeacherReminderEmail({
            centerCode: CENTER,
            teacherKey: "id:t-01",
            previewToken: firstPreviewTokenForT1,
            expectedPreviewDigest: firstPreviewDigestForT1,
            confirmSend: true,
            confirmDuplicate: true,
            nowIso: t0Iso,
            transportOverride: neverCalledTransport,
          }),
        (err: unknown) =>
          err instanceof AdminEmailServiceError &&
          err.statusCode === 409 &&
          err.code === "PREVIEW_TOKEN_ALREADY_CONSUMED"
      );

      // (b) Expired token (+16 minutes > 15m TTL)
      const freshPreview = buildTeacherEmailPreview({
        centerCode: CENTER,
        teacherKey: "id:t-02",
        nowIso: t0Iso,
      });
      await assert.rejects(
        () =>
          sendTeacherReminderEmail({
            centerCode: CENTER,
            teacherKey: "id:t-02",
            previewToken: freshPreview.previewToken,
            expectedPreviewDigest: freshPreview.previewDigest,
            confirmSend: true,
            nowIso: "2026-12-26T09:16:00.000Z",
            transportOverride: neverCalledTransport,
          }),
        (err: unknown) =>
          err instanceof AdminEmailServiceError &&
          err.statusCode === 409 &&
          err.code === "PREVIEW_TOKEN_EXPIRED"
      );

      // (c) Digest mismatch
      await assert.rejects(
        () =>
          sendTeacherReminderEmail({
            centerCode: CENTER,
            teacherKey: "id:t-02",
            previewToken: freshPreview.previewToken,
            expectedPreviewDigest: "0".repeat(64),
            confirmSend: true,
            nowIso: t0Iso,
            transportOverride: neverCalledTransport,
          }),
        (err: unknown) =>
          err instanceof AdminEmailServiceError &&
          err.statusCode === 409 &&
          err.code === "PREVIEW_DIGEST_MISMATCH"
      );

      // (d) Missing confirmSend=true via route
      const noConfirmRes = await teacherSendRoute.POST(
        makeLocalJsonRequest("/api/admin-center/email/teacher-send", {
          centerCode: CENTER,
          teacherKey: "id:t-02",
          previewToken: freshPreview.previewToken,
          expectedPreviewDigest: freshPreview.previewDigest,
          confirmSend: false,
        })
      );
      assert.equal(noConfirmRes.status, 400);
      const noConfirmJson = (await noConfirmRes.json()) as Record<string, unknown>;
      assert.equal(noConfirmJson.errorCode, "EMAIL_CONFIRMATION_REQUIRED");
      assert.equal(smtpCalls, 0);
    }
  );

  // =========================================================================
  // T4: 300s duplicate block vs confirmDuplicate: true
  // =========================================================================
  await testCase("T4: 300s duplicate window block vs confirmDuplicate: true", async () => {
    let smtpCalls = 0;
    const mockTransport: AdminEmailTransport = {
      async sendMail(msg) {
        smtpCalls += 1;
        return { accepted: [...msg.to], rejected: [] };
      },
    };

    const tPlus60Iso = "2026-12-26T09:01:00.000Z";
    const preview2 = buildTeacherEmailPreview({
      centerCode: CENTER,
      teacherKey: "id:t-01",
      nowIso: tPlus60Iso,
    });
    assert.ok(preview2.duplicateWindowWarning);
    assert.equal(preview2.duplicateWindowWarning?.secondsAgo, 60);

    // Without confirmDuplicate -> 409 DUPLICATE_EMAIL_WINDOW_300S, 0 SMTP
    await assert.rejects(
      () =>
        sendTeacherReminderEmail({
          centerCode: CENTER,
          teacherKey: "id:t-01",
          previewToken: preview2.previewToken,
          expectedPreviewDigest: preview2.previewDigest,
          confirmSend: true,
          confirmDuplicate: false,
          nowIso: tPlus60Iso,
          transportOverride: mockTransport,
        }),
      (err: unknown) =>
        err instanceof AdminEmailServiceError &&
        err.statusCode === 409 &&
        err.code === "DUPLICATE_EMAIL_WINDOW_300S" &&
        err.extra.canConfirmDuplicate === true
    );
    assert.equal(smtpCalls, 0);

    // Retry SAME preview2 with confirmDuplicate: true -> succeeds (1 SMTP)
    const retryRes = await sendTeacherReminderEmail({
      centerCode: CENTER,
      teacherKey: "id:t-01",
      previewToken: preview2.previewToken,
      expectedPreviewDigest: preview2.previewDigest,
      confirmSend: true,
      confirmDuplicate: true,
      nowIso: tPlus60Iso,
      transportOverride: mockTransport,
    });
    assert.equal(retryRes.deliveryStatus, "SENT_SMTP");
    assert.equal(smtpCalls, 1);

    // After > 300s (T0 + 400s), send without confirmDuplicate succeeds!
    const tPlus400Iso = "2026-12-26T09:06:40.000Z";
    const preview3 = buildTeacherEmailPreview({
      centerCode: CENTER,
      teacherKey: "id:t-01",
      nowIso: tPlus400Iso,
    });
    assert.equal(preview3.duplicateWindowWarning, null);
    const afterWindowRes = await sendTeacherReminderEmail({
      centerCode: CENTER,
      teacherKey: "id:t-01",
      previewToken: preview3.previewToken,
      expectedPreviewDigest: preview3.previewDigest,
      confirmSend: true,
      confirmDuplicate: false,
      nowIso: tPlus400Iso,
      transportOverride: mockTransport,
    });
    assert.equal(afterWindowRes.deliveryStatus, "SENT_SMTP");
    assert.equal(smtpCalls, 2);
  });

  // =========================================================================
  // T5: Concurrent single + batch send for SAME teacher -> EXACTLY 1 SMTP delivery!
  // =========================================================================
  await testCase(
    "T5: Concurrent single + batch send for SAME teacher ensures EXACTLY 1 SMTP delivery",
    async () => {
      const concurrentNow = "2026-12-26T09:20:00.000Z";
      const singlePrev = buildTeacherEmailPreview({
        centerCode: CENTER,
        teacherKey: "id:t-02",
        nowIso: concurrentNow,
      });
      const batchPrev = buildBatchTeacherEmailPreview({
        centerCode: CENTER,
        teacherKeys: ["id:t-02"],
        nowIso: concurrentNow,
      });
      assert.equal(batchPrev.eligibleCount, 1);

      let smtpDeliveryCount = 0;
      const slowTransport: AdminEmailTransport = {
        async sendMail(msg) {
          smtpDeliveryCount += 1;
          await new Promise((resolve) => setTimeout(resolve, 40));
          return { accepted: [...msg.to], rejected: [] };
        },
      };

      const [singleOutcome, batchOutcome] = await Promise.allSettled([
        sendTeacherReminderEmail({
          centerCode: CENTER,
          teacherKey: "id:t-02",
          previewToken: singlePrev.previewToken,
          expectedPreviewDigest: singlePrev.previewDigest,
          confirmSend: true,
          nowIso: concurrentNow,
          transportOverride: slowTransport,
        }),
        sendBatchTeacherReminderEmails({
          centerCode: CENTER,
          teacherKeys: ["id:t-02"],
          previewToken: batchPrev.previewToken,
          expectedPreviewDigest: batchPrev.previewDigest,
          confirmSend: true,
          nowIso: concurrentNow,
          transportOverride: slowTransport,
        }),
      ]);

      assert.equal(
        smtpDeliveryCount,
        1,
        `Expected EXACTLY 1 SMTP delivery under concurrent single+batch race, got ${smtpDeliveryCount}`
      );

      // Single succeeded while batch item was blocked by SENDING row (or vice versa)
      const singleSucceeded =
        singleOutcome.status === "fulfilled" &&
        singleOutcome.value.deliveryStatus === "SENT_SMTP";
      const batchItemBlocked =
        batchOutcome.status === "fulfilled" &&
        batchOutcome.value.sentCount === 0 &&
        batchOutcome.value.items?.[0]?.errorCode === "UNRESOLVED_EMAIL_PENDING_RECONCILE";
      const batchSucceededAndSingleBlocked =
        batchOutcome.status === "fulfilled" &&
        batchOutcome.value.sentCount === 1 &&
        singleOutcome.status === "rejected" &&
        singleOutcome.reason instanceof AdminEmailServiceError &&
        singleOutcome.reason.code === "UNRESOLVED_EMAIL_PENDING_RECONCILE";

      assert.ok(
        (singleSucceeded && batchItemBlocked) || batchSucceededAndSingleBlocked,
        "Exactly one must succeed and the other must be blocked by UNRESOLVED_EMAIL_PENDING_RECONCILE"
      );
    }
  );

  // =========================================================================
  // T6: Network drop -> UNKNOWN, permanently blocks single + batch + manual Gmail past 300s until reconciled
  // =========================================================================
  await testCase(
    "T6: Network drop -> UNKNOWN blocks single, batch & manual Gmail compose even past 300s until reconciled",
    async () => {
      const tDropIso = "2026-12-26T09:30:00.000Z";
      const prevT3A = buildTeacherEmailPreview({
        centerCode: CENTER,
        teacherKey: "id:t-03",
        nowIso: tDropIso,
      });
      // Pre-create a second single preview and batch preview BEFORE the network drop
      const prevT3B = buildTeacherEmailPreview({
        centerCode: CENTER,
        teacherKey: "id:t-03",
        nowIso: tDropIso,
      });
      const batchPrevT3 = buildBatchTeacherEmailPreview({
        centerCode: CENTER,
        teacherKeys: ["id:t-03"],
        nowIso: tDropIso,
      });

      const droppingTransport: AdminEmailTransport = {
        async sendMail() {
          const err = new Error("read ECONNRESET: socket closed during DATA") as Error & {
            code?: string;
            command?: string;
          };
          err.code = "ECONNRESET";
          err.command = "DATA";
          throw err;
        },
      };

      const dropRes = await sendTeacherReminderEmail({
        centerCode: CENTER,
        teacherKey: "id:t-03",
        previewToken: prevT3A.previewToken,
        expectedPreviewDigest: prevT3A.previewDigest,
        confirmSend: true,
        nowIso: tDropIso,
        transportOverride: droppingTransport,
      });
      assert.equal(dropRes.success, false);
      assert.equal(dropRes.deliveryStatus, "UNKNOWN");
      assert.equal(dropRes.deliveryStatusLabel, "Chưa rõ — cần đối chiếu");
      const unknownAuditUuid = dropRes.auditUuid!;
      assert.ok(unknownAuditUuid);

      // Advance > 300s (10 minutes later = +600s, well past 300s duplicate window!)
      const tPast300Iso = "2026-12-26T09:40:00.000Z";
      let blockedSmtpCalls = 0;
      const shouldNotFireTransport: AdminEmailTransport = {
        async sendMail(msg) {
          blockedSmtpCalls += 1;
          return { accepted: [...msg.to], rejected: [] };
        },
      };

      // (a) Unconfigured SMTP preview past 300s MUST STILL block manualGmailComposeUrl!
      setSmtpEnv({ host: "", port: "587", username: "", password: "", useTls: "starttls" });
      const blockedPreviewNoSmtp = buildTeacherEmailPreview({
        centerCode: CENTER,
        teacherKey: "id:t-03",
        nowIso: tPast300Iso,
      });
      assert.equal(blockedPreviewNoSmtp.hasUnresolvedAudit, true);
      assert.equal(blockedPreviewNoSmtp.unresolvedAuditUuid, unknownAuditUuid);
      assert.equal(blockedPreviewNoSmtp.canSend, false);
      assert.equal(
        blockedPreviewNoSmtp.manualGmailComposeUrl,
        null,
        "Manual Gmail compose MUST be blocked while UNKNOWN audit is unresolved!"
      );

      // Restore SMTP env
      setSmtpEnv({
        host: "smtp.test.mindx.local",
        port: "587",
        username: "ops@mindx.edu.vn",
        password: "abcd efgh ijkl mnop",
        from: "MindX Ops <ops@mindx.edu.vn>",
        useTls: "starttls",
      });

      // (b) Single send past 300s (even with confirmDuplicate: true!) MUST fail closed
      await assert.rejects(
        () =>
          sendTeacherReminderEmail({
            centerCode: CENTER,
            teacherKey: "id:t-03",
            previewToken: prevT3B.previewToken,
            expectedPreviewDigest: prevT3B.previewDigest,
            confirmSend: true,
            confirmDuplicate: true,
            nowIso: tPast300Iso,
            transportOverride: shouldNotFireTransport,
          }),
        (err: unknown) =>
          err instanceof AdminEmailServiceError &&
          err.statusCode === 409 &&
          err.code === "UNRESOLVED_EMAIL_PENDING_RECONCILE"
      );

      // (c) Batch preview past 300s MUST exclude T3 into skippedItems
      const batchPrevAfterDrop = buildBatchTeacherEmailPreview({
        centerCode: CENTER,
        teacherKeys: ["id:t-03", "id:t-04"],
        nowIso: tPast300Iso,
      });
      const t3Item = batchPrevAfterDrop.items.find((i) => i.teacherKey === "id:t-03");
      assert.equal(t3Item?.eligible, false);
      assert.equal(t3Item?.hasUnresolvedAudit, true);
      assert.ok(
        batchPrevAfterDrop.skippedItems.some(
          (s) => s.teacherKey === "id:t-03" && s.blockedCode === "UNRESOLVED_EMAIL_PENDING_RECONCILE"
        )
      );

      // (d) Batch send using pre-drop batch token MUST ALSO block T3!
      const batchSendBlocked = await sendBatchTeacherReminderEmails({
        centerCode: CENTER,
        teacherKeys: ["id:t-03"],
        previewToken: batchPrevT3.previewToken,
        expectedPreviewDigest: batchPrevT3.previewDigest,
        confirmSend: true,
        confirmDuplicate: true,
        nowIso: tPast300Iso,
        transportOverride: shouldNotFireTransport,
      });
      assert.equal(batchSendBlocked.sentCount, 0);
      assert.equal(
        batchSendBlocked.items?.[0]?.errorCode,
        "UNRESOLVED_EMAIL_PENDING_RECONCILE"
      );
      assert.equal(blockedSmtpCalls, 0);

      // (e) Reconcile route rejects empty note (400)
      const emptyNoteRes = await reconcileRoute.POST(
        makeLocalJsonRequest("/api/admin-center/email/reconcile", {
          auditUuid: unknownAuditUuid,
          resolvedStatus: "RECONCILED_NOT_SENT",
          reconcileNote: "   ",
        })
      );
      assert.equal(emptyNoteRes.status, 400);

      // (f) GET reconcile lists unresolved audit with 0 raw emails
      const listRes = await reconcileRoute.GET(
        makeLocalGetRequest(`/api/admin-center/email/reconcile?centerCode=${CENTER}`)
      );
      assert.equal(listRes.status, 200);
      const listText = await listRes.text();
      assert.ok(listText.includes(unknownAuditUuid));
      assert.equal(listText.includes("cuong.lm@mindx.edu.vn"), false);

      // (g) POST reconcile accepts alias RECONCILED_NOT_SENT -> normalizes to RECONCILED_CONFIRMED_NOT_SENT
      const recRes = await reconcileRoute.POST(
        makeLocalJsonRequest("/api/admin-center/email/reconcile", {
          auditUuid: unknownAuditUuid,
          resolvedStatus: "RECONCILED_NOT_SENT",
          reconcileNote: "Đã kiểm tra hộp thư Sent: email không tồn tại.",
        })
      );
      assert.equal(recRes.status, 200);
      const recJson = (await recRes.json()) as {
        success: boolean;
        audit: { deliveryStatus: string; reconciledAt: string | null };
      };
      assert.equal(recJson.success, true);
      assert.equal(recJson.audit.deliveryStatus, "RECONCILED_CONFIRMED_NOT_SENT");
      assert.ok(recJson.audit.reconciledAt);

      // (h) Double reconciliation -> 409
      const dupRecRes = await reconcileRoute.POST(
        makeLocalJsonRequest("/api/admin-center/email/reconcile", {
          auditUuid: unknownAuditUuid,
          resolvedStatus: "RECONCILED_CONFIRMED_SENT",
          reconcileNote: "Thử đối chiếu lại lần 2",
        })
      );
      assert.equal(dupRecRes.status, 409);

      // (i) After reconcile: manual Gmail compose works again when SMTP unconfigured!
      setSmtpEnv({ host: "", port: "587", username: "", password: "", useTls: "starttls" });
      const unlockedPreviewNoSmtp = buildTeacherEmailPreview({
        centerCode: CENTER,
        teacherKey: "id:t-03",
        nowIso: tPast300Iso,
      });
      assert.equal(unlockedPreviewNoSmtp.hasUnresolvedAudit, false);
      assert.ok(
        unlockedPreviewNoSmtp.manualGmailComposeUrl?.startsWith(
          "https://mail.google.com/mail/?view=cm&fs=1&to="
        )
      );

      // Restore SMTP & verify T3 can now send cleanly!
      setSmtpEnv({
        host: "smtp.test.mindx.local",
        port: "587",
        username: "ops@mindx.edu.vn",
        password: "abcd efgh ijkl mnop",
        from: "MindX Ops <ops@mindx.edu.vn>",
        useTls: "starttls",
      });
      const unlockedPrev = buildTeacherEmailPreview({
        centerCode: CENTER,
        teacherKey: "id:t-03",
        nowIso: tPast300Iso,
      });
      const unlockedSend = await sendTeacherReminderEmail({
        centerCode: CENTER,
        teacherKey: "id:t-03",
        previewToken: unlockedPrev.previewToken,
        expectedPreviewDigest: unlockedPrev.previewDigest,
        confirmSend: true,
        nowIso: tPast300Iso,
        transportOverride: {
          async sendMail(msg) {
            return { accepted: [...msg.to], rejected: [] };
          },
        },
      });
      assert.equal(unlockedSend.deliveryStatus, "SENT_SMTP");
    }
  );

  // =========================================================================
  // T7: Teacher finishes work after preview -> pre-send freshness blocks (409 STALE_AFTER_PREVIEW)
  // =========================================================================
  await testCase(
    "T7: Teacher finishes work after preview -> pre-send freshness check blocks (409 STALE_AFTER_PREVIEW, 0 SMTP)",
    async () => {
      const tFreshIso = "2026-12-26T09:50:00.000Z";
      const previewT4 = buildTeacherEmailPreview({
        centerCode: CENTER,
        teacherKey: "id:t-04",
        nowIso: tFreshIso,
      });
      assert.equal(previewT4.canSend, true);

      // Simulate teacher T4 finishing attendance on VT-C4K-JSB04 immediately after preview (same second!)
      const existingRow = adminCenterRepo.findClass("VT-C4K-JSB04")!;
      const weeklyObj = JSON.parse(existingRow.weeklyOpsJson);
      weeklyObj.attendanceStatus = "COMPLETED";
      weeklyObj.unmarkedCount = 0;
      adminCenterRepo.upsertClass({
        ...existingRow,
        weeklyOpsJson: JSON.stringify(weeklyObj),
      });

      let smtpCalls = 0;
      await assert.rejects(
        () =>
          sendTeacherReminderEmail({
            centerCode: CENTER,
            teacherKey: "id:t-04",
            previewToken: previewT4.previewToken,
            expectedPreviewDigest: previewT4.previewDigest,
            confirmSend: true,
            nowIso: tFreshIso,
            transportOverride: {
              async sendMail(msg) {
                smtpCalls += 1;
                return { accepted: [...msg.to], rejected: [] };
              },
            },
          }),
        (err: unknown) =>
          err instanceof AdminEmailServiceError &&
          err.statusCode === 409 &&
          err.code === "STALE_AFTER_PREVIEW"
      );
      assert.equal(smtpCalls, 0);

      // Also verify preview rejects 409 SNAPSHOT_STALE_MUTATED when operational updatedAt > snapshot.createdAt
      const db = getDb();
      db.prepare(
        `UPDATE admin_center_classes SET updatedAt = '2099-01-01 00:00:00' WHERE classCode = 'VT-C4K-JSB04'`
      ).run();
      assert.throws(
        () =>
          buildTeacherEmailPreview({
            centerCode: CENTER,
            teacherKey: "id:t-04",
            nowIso: tFreshIso,
          }),
        (err: unknown) =>
          err instanceof AdminEmailServiceError &&
          err.statusCode === 409 &&
          err.code === "SNAPSHOT_STALE_MUTATED"
      );

      // Re-seed clean snapshot for remaining tests
      seedClassesAndSnapshot();
    }
  );

  // =========================================================================
  // T8: Batch features — 24h recentlyReminded24h, >30 cap (422), skippedItems, mid-batch stop
  // =========================================================================
  await testCase(
    "T8: Batch 24h recent-reminder auto-deselect, >30 cap (422), skippedItems & mid-batch stop",
    async () => {
      // (a) >30 teachers rejected with HTTP 422 BATCH_LIMIT_EXCEEDED on route
      const keys31 = Array.from({ length: 31 }, (_, i) => `id:teacher-${i + 1}`);
      const overCapRes = await batchPreviewRoute.POST(
        makeLocalJsonRequest("/api/admin-center/email/batch-preview", {
          centerCode: CENTER,
          teacherKeys: keys31,
        })
      );
      assert.equal(overCapRes.status, 422);
      const overCapJson = (await overCapRes.json()) as Record<string, unknown>;
      assert.equal(overCapJson.errorCode, "BATCH_LIMIT_EXCEEDED");

      // (b) 24h recent reminder metadata + skipped ineligible teachers
      const tBatchIso = "2026-12-26T10:00:00.000Z";
      const batchPrev = buildBatchTeacherEmailPreview({
        centerCode: CENTER,
        teacherKeys: [
          "id:t-01", // reminded <24h -> eligible: true, recentlyReminded24h: true, defaultSelected: false
          "id:t-04", // not reminded -> eligible: true, recentlyReminded24h: false, defaultSelected: true
          "id:t-05",
          "id:t-06",
          "user:minhdq", // Tier 3 unconfirmed (NEEDS_FIRST_CONFIRM) -> skipped (NO Tier-2 bypass!)
          "name:trần hà", // Duplicate active name -> CONFLICT_REVIEW -> skipped
        ],
        nowIso: tBatchIso,
      });
      const itemT1 = batchPrev.items.find((i) => i.teacherKey === "id:t-01");
      const itemT4 = batchPrev.items.find((i) => i.teacherKey === "id:t-04");
      assert.equal(itemT1?.eligible, true);
      assert.equal(itemT1?.recentlyReminded24h, true);
      assert.equal(itemT1?.defaultSelected, false);
      assert.equal(itemT4?.eligible, true);
      assert.equal(itemT4?.recentlyReminded24h, false);
      assert.equal(itemT4?.defaultSelected, true);
      assert.equal(batchPrev.blockedCount, 2);
      assert.equal(batchPrev.skippedItems.length, 2);
      assert.ok(
        batchPrev.skippedItems.some(
          (s) => s.teacherKey === "user:minhdq" && s.blockedCode === "NEEDS_FIRST_CONFIRM"
        ),
        "Tier-3 unconfirmed teacher MUST be skipped with NEEDS_FIRST_CONFIRM"
      );
      assert.ok(
        batchPrev.skippedItems.some(
          (s) => s.teacherKey === "name:trần hà" && s.blockedCode !== "TEACHER_NOT_FOUND"
        ),
        "Conflicted duplicate-name teacher MUST be skipped as conflict"
      );

      // (c) Mid-batch stop prevents subsequent emails!
      const stopBatchPrev = buildBatchTeacherEmailPreview({
        centerCode: CENTER,
        teacherKeys: ["id:t-04", "id:t-05", "id:t-06"],
        nowIso: tBatchIso,
      });
      assert.equal(stopBatchPrev.eligibleCount, 3);

      let stopFlag = false;
      const deliveredTo: string[] = [];
      const stopResult = await sendBatchTeacherReminderEmails({
        centerCode: CENTER,
        teacherKeys: ["id:t-04", "id:t-05", "id:t-06"],
        previewToken: stopBatchPrev.previewToken,
        expectedPreviewDigest: stopBatchPrev.previewDigest,
        confirmSend: true,
        nowIso: tBatchIso,
        shouldStop: () => stopFlag,
        transportOverride: {
          async sendMail(msg) {
            deliveredTo.push(...msg.to);
            // Operator clicks Stop right after first email completes!
            stopFlag = true;
            return { accepted: [...msg.to], rejected: [] };
          },
        },
      });
      assert.equal(deliveredTo.length, 1);
      assert.equal(stopResult.sentCount, 1);
      assert.equal(stopResult.skippedCount, 2);
      assert.equal(stopResult.stoppedEarly, true);
      assert.equal(stopResult.items?.[1]?.errorCode, "BATCH_STOPPED_BY_OPERATOR");
      assert.equal(stopResult.items?.[2]?.errorCode, "BATCH_STOPPED_BY_OPERATOR");

      // (d) STOP action endpoint works cleanly
      const stopRouteRes = await batchSendRoute.POST(
        makeLocalJsonRequest("/api/admin-center/email/batch-send", {
          action: "STOP",
          batchUuid: "batch_test_signal_1",
        })
      );
      assert.equal(stopRouteRes.status, 200);
    }
  );

  // =========================================================================
  // T9: Manager report allowlist/trial fail-closed (422) & manual Gmail CSV warning
  // =========================================================================
  await testCase(
    "T9: Manager report empty allowlist/trial fail-closed (422), unauthorized recipient (422) & manual Gmail CSV notice",
    async () => {
      // Empty defaults fail closed
      setSmtpEnv({
        host: "smtp.test.mindx.local",
        port: "587",
        username: "ops@mindx.edu.vn",
        password: "abcd efgh ijkl mnop",
        from: "MindX Ops <ops@mindx.edu.vn>",
        useTls: "starttls",
        trialTo: "",
        managerAllowlist: "",
      });

      const emptyTrialRes = await managerPreviewRoute.POST(
        makeLocalJsonRequest("/api/admin-center/email/manager-preview", {
          centerCode: CENTER,
          mode: "trial",
        })
      );
      assert.equal(emptyTrialRes.status, 422);
      assert.equal(
        ((await emptyTrialRes.json()) as Record<string, unknown>).errorCode,
        "TRIAL_RECIPIENT_NOT_CONFIGURED"
      );

      const emptyAllowRes = await managerPreviewRoute.POST(
        makeLocalJsonRequest("/api/admin-center/email/manager-preview", {
          centerCode: CENTER,
          mode: "official",
          recipients: ["mgr1@mindx.edu.vn"],
        })
      );
      assert.equal(emptyAllowRes.status, 422);
      assert.equal(
        ((await emptyAllowRes.json()) as Record<string, unknown>).errorCode,
        "MANAGER_ALLOWLIST_EMPTY"
      );

      // Configure trial + allowlist
      setSmtpEnv({
        host: "",
        port: "587",
        username: "",
        password: "",
        useTls: "starttls",
        trialTo: "owner.trial@mindx.edu.vn",
        managerAllowlist: "mgr1@mindx.edu.vn, mgr2@mindx.edu.vn",
      });

      // Official without explicit selection -> 422 OFFICIAL_RECIPIENTS_REQUIRED
      const noSelectRes = await managerPreviewRoute.POST(
        makeLocalJsonRequest("/api/admin-center/email/manager-preview", {
          centerCode: CENTER,
          mode: "official",
        })
      );
      assert.equal(noSelectRes.status, 422);
      assert.equal(
        ((await noSelectRes.json()) as Record<string, unknown>).errorCode,
        "OFFICIAL_RECIPIENTS_REQUIRED"
      );

      // Unauthorized recipient -> 422 UNAUTHORIZED_EMAIL_RECIPIENT
      const unauthRes = await managerPreviewRoute.POST(
        makeLocalJsonRequest("/api/admin-center/email/manager-preview", {
          centerCode: CENTER,
          mode: "official",
          recipients: ["mgr1@mindx.edu.vn", "outsider@evil.com"],
        })
      );
      assert.equal(unauthRes.status, 422);
      assert.equal(
        ((await unauthRes.json()) as Record<string, unknown>).errorCode,
        "UNAUTHORIZED_EMAIL_RECIPIENT"
      );

      // Trial mode with unconfigured SMTP -> manualGmailComposeUrl + csvNotAttachedInManualCompose: true
      const trialNoSmtpRes = await managerPreviewRoute.POST(
        makeLocalJsonRequest("/api/admin-center/email/manager-preview", {
          centerCode: CENTER,
          mode: "trial",
        })
      );
      assert.equal(trialNoSmtpRes.status, 200);
      const trialJson = (await trialNoSmtpRes.json()) as {
        preview: ReturnType<typeof buildManagerReportEmailPreview>;
      };
      assert.equal(trialJson.preview.canSend, false);
      assert.equal(trialJson.preview.csvNotAttachedInManualCompose, true);
      assert.ok(
        trialJson.preview.manualGmailComposeUrl?.startsWith(
          "https://mail.google.com/mail/?view=cm&fs=1&to="
        )
      );
    }
  );

  // =========================================================================
  // T10: Manager report UTF-8 BOM OWASP-safe CSV attachment & PARTIAL acceptance (1 accepted, 1 rejected)
  // =========================================================================
  await testCase(
    "T10: Manager report byte-for-byte UTF-8 BOM OWASP-safe CSV attachment (0 PII) & PARTIAL acceptance (NOT SENT_SMTP)",
    async () => {
      setSmtpEnv({
        host: "smtp.test.mindx.local",
        port: "587",
        username: "ops@mindx.edu.vn",
        password: "abcd efgh ijkl mnop",
        from: "MindX Ops <ops@mindx.edu.vn>",
        useTls: "starttls",
        trialTo: "owner.trial@mindx.edu.vn",
        managerAllowlist: "mgr1@mindx.edu.vn, mgr2@mindx.edu.vn",
      });

      const tMgrIso = "2026-12-26T10:15:00.000Z";
      // Select official recipients via 0-based indices (0 raw emails from browser!)
      const officialPrev = buildManagerReportEmailPreview({
        centerCode: CENTER,
        mode: "official",
        recipientIndices: [0, 1],
        nowIso: tMgrIso,
      });
      assert.equal(officialPrev.canSend, true);
      assert.equal(officialPrev.recipientCount, 2);
      assert.equal(officialPrev.availableAllowlistRecipients.length, 2);
      assert.equal(
        JSON.stringify(officialPrev.availableAllowlistRecipients).includes("mgr1@mindx.edu.vn"),
        false
      );

      let capturedMsg: AdminEmailMessageInput | null = null;
      const partialResult = await sendManagerReportEmail({
        centerCode: CENTER,
        mode: "official",
        recipientSha256List: officialPrev.recipientSha256List,
        previewToken: officialPrev.previewToken,
        expectedPreviewDigest: officialPrev.previewDigest,
        confirmSend: true,
        nowIso: tMgrIso,
        transportOverride: {
          async sendMail(msg) {
            capturedMsg = msg;
            // 1 accepted, 1 rejected -> MUST be classified as PARTIAL, NEVER SENT_SMTP!
            return {
              accepted: ["mgr1@mindx.edu.vn"],
              rejected: ["mgr2@mindx.edu.vn"],
            };
          },
        },
      });

      assert.equal(partialResult.deliveryStatus, "PARTIAL");
      assert.equal(partialResult.success, false);
      assert.equal(partialResult.acceptedCount, 1);
      assert.equal(partialResult.rejectedCount, 1);

      // Verify CSV attachment byte-for-byte
      assert.ok(capturedMsg);
      const msg = capturedMsg as AdminEmailMessageInput;
      assert.equal(msg.attachments?.length, 1);
      const csvBuf = msg.attachments![0].content;
      assert.equal(csvBuf[0], 0xef, "CSV byte 0 must be UTF-8 BOM 0xEF");
      assert.equal(csvBuf[1], 0xbb, "CSV byte 1 must be UTF-8 BOM 0xBB");
      assert.equal(csvBuf[2], 0xbf, "CSV byte 2 must be UTF-8 BOM 0xBF");
      assert.equal(sha256Hex(csvBuf), officialPrev.csvSha256);

      const csvText = csvBuf.toString("utf8");
      assert.ok(
        csvText.includes(`"'=CMD|' /C CALC'!A0"`),
        "OWASP formula injection cell MUST be neutralized with leading single quote"
      );
      for (const forbidden of [
        "Nguyễn Bảo Nam",
        "Trần Minh Khôi",
        "QC_NOTE_SECRET_XYZ",
        "TEACHER_NOTE_SECRET_ABC",
      ]) {
        assert.equal(csvText.includes(forbidden), false);
        assert.equal(msg.html.includes(forbidden), false);
        assert.equal(msg.text.includes(forbidden), false);
      }

      // Trial mode send -> SENT_SMTP
      const trialPrev = buildManagerReportEmailPreview({
        centerCode: CENTER,
        mode: "trial",
        nowIso: tMgrIso,
      });
      assert.ok(trialPrev.subject.startsWith("[THỬ NGHIỆM]"));
      const trialSend = await sendManagerReportEmail({
        centerCode: CENTER,
        mode: "trial",
        previewToken: trialPrev.previewToken,
        expectedPreviewDigest: trialPrev.previewDigest,
        confirmSend: true,
        nowIso: tMgrIso,
        transportOverride: {
          async sendMail(m) {
            assert.deepEqual(m.to, ["owner.trial@mindx.edu.vn"]);
            return { accepted: [...m.to], rejected: [] };
          },
        },
      });
      assert.equal(trialSend.success, true);
      assert.equal(trialSend.deliveryStatus, "SENT_SMTP");
      assert.equal(trialSend.deliveryStatusLabel, "Máy chủ đã nhận");

      // Manager send route rejects unauthorized recipient even with a valid token (422)
      const mgrRouteUnauth = await managerSendRoute.POST(
        makeLocalJsonRequest("/api/admin-center/email/manager-send", {
          centerCode: CENTER,
          mode: "official",
          recipients: ["evil@attacker.com"],
          previewToken: trialPrev.previewToken,
          expectedPreviewDigest: trialPrev.previewDigest,
          confirmSend: true,
        })
      );
      assert.equal(mgrRouteUnauth.status, 422);
    }
  );

  // =========================================================================
  // T11: Secret redaction (BOTH raw 4x4 & stripped password + raw email redacted!)
  // =========================================================================
  await testCase(
    "T11: Secret redaction strips BOTH raw 'abcd efgh ijkl mnop' and stripped 'abcdefghijklmnop' + raw emails from SMTP errors",
    async () => {
      const tSecretIso = "2026-12-26T10:30:00.000Z";
      const prevT5 = buildTeacherEmailPreview({
        centerCode: CENTER,
        teacherKey: "id:t-05",
        nowIso: tSecretIso,
      });

      const authErrTransport: AdminEmailTransport = {
        async sendMail() {
          const err = new Error(
            "535 Invalid login for ops@mindx.edu.vn raw='abcd efgh ijkl mnop' stripped='abcdefghijklmnop' to huy.hg@mindx.edu.vn bounce=bounce@other.mindx.edu.vn."
          ) as Error & { code?: string; responseCode?: number; command?: string };
          err.code = "EAUTH";
          err.responseCode = 535;
          err.command = "AUTH";
          throw err;
        },
      };

      const res = await sendTeacherReminderEmail({
        centerCode: CENTER,
        teacherKey: "id:t-05",
        previewToken: prevT5.previewToken,
        expectedPreviewDigest: prevT5.previewDigest,
        confirmSend: true,
        nowIso: tSecretIso,
        transportOverride: authErrTransport,
      });

      assert.equal(res.success, false);
      assert.equal(res.deliveryStatus, "REJECTED");
      const errOut = res.errorMessage || "";
      assert.equal(errOut.includes("abcd efgh ijkl mnop"), false);
      assert.equal(errOut.includes("abcdefghijklmnop"), false);
      assert.equal(errOut.includes("huy.hg@mindx.edu.vn"), false);
      assert.equal(errOut.includes("ops@mindx.edu.vn"), false);
      assert.equal(errOut.includes("bounce@other.mindx.edu.vn"), false);
      assert.ok(errOut.includes("[REDACTED]"));
      assert.ok(errOut.includes("[REDACTED_EMAIL]."));

      // Verify persisted SQLite audit row is also 100% redacted!
      const storedAudit = adminCenterRepo.getEmailAuditLogByUuid(res.auditUuid!)!;
      assert.equal(storedAudit.errorMessage?.includes("abcd efgh ijkl mnop"), false);
      assert.equal(storedAudit.errorMessage?.includes("abcdefghijklmnop"), false);
      assert.equal(storedAudit.errorMessage?.includes("huy.hg@mindx.edu.vn"), false);

      // Verify toAdminEmailErrorResponsePayload redacts raw+stripped secrets & emails
      const mapped = toAdminEmailErrorResponsePayload(
        new Error("Leak test abcd efgh ijkl mnop / abcdefghijklmnop / mgr1@mindx.edu.vn")
      );
      const mappedStr = JSON.stringify(mapped.body);
      assert.equal(mappedStr.includes("abcd efgh ijkl mnop"), false);
      assert.equal(mappedStr.includes("abcdefghijklmnop"), false);
      assert.equal(mappedStr.includes("mgr1@mindx.edu.vn"), false);
    }
  );

  // =========================================================================
  // T12: outbound_dispatch_guard locked after restore / corrupt blocks BOTH preview & send (423)
  // =========================================================================
  await testCase(
    "T12: outbound_dispatch_guard locked after restore or corrupt blocks preview & send fail-closed (423)",
    async () => {
      const tGuardIso = "2026-12-26T10:45:00.000Z";
      // Create valid preview BEFORE restore lock engages
      const preLockPrev = buildTeacherEmailPreview({
        centerCode: CENTER,
        teacherKey: "id:t-06",
        nowIso: tGuardIso,
      });

      // Engage restore lock!
      lockOutboundDispatchForRestore({
        reason: "Khóa an toàn sau khôi phục SQLite backup 2026-12-25",
        restoredFromBackup: "mindx_bot-20261225.db",
      });

      // (a) Preview blocked fail-closed (423)
      assert.throws(
        () =>
          buildTeacherEmailPreview({
            centerCode: CENTER,
            teacherKey: "id:t-06",
            nowIso: tGuardIso,
          }),
        (err: unknown) =>
          err instanceof AdminEmailServiceError &&
          err.statusCode === 423 &&
          err.code === "OUTBOUND_DISPATCH_GUARD_LOCKED"
      );
      assert.throws(
        () =>
          buildBatchTeacherEmailPreview({
            centerCode: CENTER,
            teacherKeys: ["id:t-06"],
            nowIso: tGuardIso,
          }),
        (err: unknown) =>
          err instanceof AdminEmailServiceError &&
          err.statusCode === 423 &&
          err.code === "OUTBOUND_DISPATCH_GUARD_LOCKED"
      );
      assert.throws(
        () =>
          buildManagerReportEmailPreview({
            centerCode: CENTER,
            mode: "trial",
            nowIso: tGuardIso,
          }),
        (err: unknown) =>
          err instanceof AdminEmailServiceError &&
          err.statusCode === 423 &&
          err.code === "OUTBOUND_DISPATCH_GUARD_LOCKED"
      );

      // (b) Send with pre-lock valid preview token blocked fail-closed (423, 0 SMTP)
      let smtpCalls = 0;
      await assert.rejects(
        () =>
          sendTeacherReminderEmail({
            centerCode: CENTER,
            teacherKey: "id:t-06",
            previewToken: preLockPrev.previewToken,
            expectedPreviewDigest: preLockPrev.previewDigest,
            confirmSend: true,
            nowIso: tGuardIso,
            transportOverride: {
              async sendMail(msg) {
                smtpCalls += 1;
                return { accepted: [...msg.to], rejected: [] };
              },
            },
          }),
        (err: unknown) =>
          err instanceof AdminEmailServiceError &&
          err.statusCode === 423 &&
          err.code === "OUTBOUND_DISPATCH_GUARD_LOCKED"
      );
      assert.equal(smtpCalls, 0);

      // (c) Corrupt guard JSON -> ALSO blocked fail-closed (423)
      const guardPath = resolveOutboundDispatchGuardPath();
      const savedGuardJson = fs.readFileSync(guardPath, "utf8");
      fs.writeFileSync(guardPath, "{corrupt-json", "utf8");
      assert.throws(
        () =>
          buildTeacherEmailPreview({
            centerCode: CENTER,
            teacherKey: "id:t-06",
            nowIso: tGuardIso,
          }),
        (err: unknown) =>
          err instanceof AdminEmailServiceError &&
          err.statusCode === 423 &&
          err.code === "OUTBOUND_DISPATCH_GUARD_LOCKED"
      );
      fs.writeFileSync(guardPath, savedGuardJson, "utf8");

      // (d) Operator reconciles & unlocks guard -> preview & send work again!
      reconcileAndUnlockOutboundDispatch({
        reconciledBy: "test-operator",
        confirmReconciled: true,
        watermarks: {},
      });
      const postUnlockSend = await sendTeacherReminderEmail({
        centerCode: CENTER,
        teacherKey: "id:t-06",
        previewToken: preLockPrev.previewToken,
        expectedPreviewDigest: preLockPrev.previewDigest,
        confirmSend: true,
        nowIso: tGuardIso,
        transportOverride: {
          async sendMail(msg) {
            smtpCalls += 1;
            return { accepted: [...msg.to], rejected: [] };
          },
        },
      });
      assert.equal(postUnlockSend.deliveryStatus, "SENT_SMTP");
      assert.equal(smtpCalls, 1);
    }
  );

  // =========================================================================
  // T13: Local Request Guard (403) on email routes
  // =========================================================================
  await testCase("T13: Local request guard rejects non-local / cross-site requests with 403", async () => {
    const remoteReq = new Request("http://evil.example.com/api/admin-center/email/teacher-preview", {
      method: "POST",
      headers: { host: "evil.example.com", "content-type": "application/json" },
      body: JSON.stringify({ teacherKey: "id:t-01" }),
    });
    const remoteRes = await teacherPreviewRoute.POST(remoteReq);
    assert.equal(remoteRes.status, 403);

    const crossSiteRes = await reconcileRoute.GET(
      makeLocalGetRequest("/api/admin-center/email/reconcile", {
        "sec-fetch-site": "cross-site",
      })
    );
    assert.equal(crossSiteRes.status, 403);
  });

  // =========================================================================
  // T14: Real local loopback (127.0.0.1) fake SMTP server via real nodemailer + MISSING/WATERMARK_LAG guard + Tier-3/Conflict single-preview block
  // =========================================================================
  await testCase(
    "T14: Real loopback 127.0.0.1 fake SMTP wire delivery via manager-send route + MISSING/WATERMARK_LAG guard + Tier-3/Conflict block",
    async () => {
      // (a) Single teacher preview rejects unconfirmed Tier-3 (NO Tier-2 bypass!) & CONFLICT_REVIEW (422)
      assert.throws(
        () =>
          buildTeacherEmailPreview({
            centerCode: CENTER,
            teacherKey: "user:minhdq",
            nowIso: "2026-12-26T11:00:00.000Z",
          }),
        (err: unknown) =>
          err instanceof AdminEmailServiceError &&
          err.statusCode === 422 &&
          err.code === "NEEDS_FIRST_CONFIRM"
      );
      assert.throws(
        () =>
          buildTeacherEmailPreview({
            centerCode: CENTER,
            teacherKey: "name:trần hà",
            nowIso: "2026-12-26T11:00:00.000Z",
          }),
        (err: unknown) =>
          err instanceof AdminEmailServiceError && err.statusCode === 422
      );

      // Confirm Tier-3 link -> preview succeeds (VERIFIED_LINKED_NAME); invalidate link before send -> 409 STALE_AFTER_PREVIEW!
      adminCenterRepo.confirmTeacherIdentityLink(
        CENTER,
        "đặng quốc minh",
        "t-tier3",
        "test-admin"
      );
      const linkedPrev = buildTeacherEmailPreview({
        centerCode: CENTER,
        teacherKey: "user:minhdq",
        nowIso: "2026-12-26T11:00:00.000Z",
      });
      assert.equal(linkedPrev.canSend, true);
      assert.equal(linkedPrev.identityStatus, "VERIFIED_LINKED_NAME");

      adminCenterRepo.invalidateTeacherIdentityLink(
        CENTER,
        "đặng quốc minh",
        "REVOKED_AFTER_PREVIEW"
      );
      let revokedSmtpCalls = 0;
      await assert.rejects(
        () =>
          sendTeacherReminderEmail({
            centerCode: CENTER,
            teacherKey: "user:minhdq",
            previewToken: linkedPrev.previewToken,
            expectedPreviewDigest: linkedPrev.previewDigest,
            confirmSend: true,
            nowIso: "2026-12-26T11:00:00.000Z",
            transportOverride: {
              async sendMail(msg) {
                revokedSmtpCalls += 1;
                return { accepted: [...msg.to], rejected: [] };
              },
            },
          }),
        (err: unknown) =>
          err instanceof AdminEmailServiceError &&
          err.statusCode === 409 &&
          err.code === "STALE_AFTER_PREVIEW"
      );
      assert.equal(revokedSmtpCalls, 0);

      // (b) Start ephemeral loopback-only fake SMTP server (127.0.0.1:0 — 0 external network!)
      const receivedEnvelopes: { mailFrom: string; rcptTo: string[]; data: string }[] = [];
      const smtpServer = net.createServer((socket) => {
        let state: "CMD" | "DATA" | "AUTH_USER" | "AUTH_PASS" = "CMD";
        let buffer = "";
        let current = { mailFrom: "", rcptTo: [] as string[], data: "" };
        socket.write("220 fake.mindx.local ESMTP Ready\r\n");

        socket.on("data", (chunk) => {
          buffer += chunk.toString("utf8");
          while (true) {
            if (state === "DATA") {
              const endIdx = buffer.indexOf("\r\n.\r\n");
              if (endIdx === -1) break;
              current.data = buffer.slice(0, endIdx);
              buffer = buffer.slice(endIdx + 5);
              receivedEnvelopes.push(current);
              current = { mailFrom: "", rcptTo: [], data: "" };
              state = "CMD";
              socket.write("250 2.0.0 OK queued\r\n");
              continue;
            }
            const nlIdx = buffer.indexOf("\r\n");
            if (nlIdx === -1) break;
            const line = buffer.slice(0, nlIdx);
            buffer = buffer.slice(nlIdx + 2);
            const upper = line.toUpperCase();

            if (state === "AUTH_USER") {
              state = "AUTH_PASS";
              socket.write("334 UGFzc3dvcmQ6\r\n");
            } else if (state === "AUTH_PASS") {
              state = "CMD";
              socket.write("235 2.7.0 Authentication successful\r\n");
            } else if (upper.startsWith("EHLO") || upper.startsWith("HELO")) {
              socket.write("250-fake.mindx.local\r\n250 AUTH PLAIN LOGIN\r\n");
            } else if (upper.startsWith("AUTH PLAIN")) {
              socket.write("235 2.7.0 Authentication successful\r\n");
            } else if (upper.startsWith("AUTH LOGIN")) {
              state = "AUTH_USER";
              socket.write("334 VXNlcm5hbWU6\r\n");
            } else if (upper.startsWith("MAIL FROM:")) {
              current.mailFrom = line.slice(10).trim();
              socket.write("250 2.1.0 OK\r\n");
            } else if (upper.startsWith("RCPT TO:")) {
              current.rcptTo.push(line.slice(8).trim());
              socket.write("250 2.1.5 OK\r\n");
            } else if (upper === "DATA") {
              state = "DATA";
              socket.write("354 End data with <CR><LF>.<CR><LF>\r\n");
            } else if (upper === "QUIT") {
              socket.write("221 2.0.0 Bye\r\n");
              socket.end();
              return;
            } else {
              socket.write("250 OK\r\n");
            }
          }
        });
      });

      await new Promise<void>((resolve) => {
        smtpServer.listen(0, "127.0.0.1", () => resolve());
      });
      const address = smtpServer.address();
      assert.ok(address && typeof address === "object");

      try {
        setSmtpEnv({
          host: "127.0.0.1",
          port: String(address.port),
          username: "local-ops@mindx.edu.vn",
          password: "abcd efgh ijkl mnop",
          from: "MindX Local <local-ops@mindx.edu.vn>",
          useTls: "false",
          trialTo: "owner.trial@mindx.edu.vn",
          managerAllowlist: "mgr1@mindx.edu.vn, mgr2@mindx.edu.vn",
        });

        // Preview & Send via actual Next.js API routes over real loopback SMTP!
        const prevRes = await managerPreviewRoute.POST(
          makeLocalJsonRequest("/api/admin-center/email/manager-preview", {
            centerCode: CENTER,
            mode: "trial",
          })
        );
        assert.equal(prevRes.status, 200);
        const prevJson = (await prevRes.json()) as {
          preview: ReturnType<typeof buildManagerReportEmailPreview>;
        };
        assert.equal(prevJson.preview.canSend, true);

        const sendRes = await managerSendRoute.POST(
          makeLocalJsonRequest("/api/admin-center/email/manager-send", {
            centerCode: CENTER,
            mode: "trial",
            previewToken: prevJson.preview.previewToken,
            expectedPreviewDigest: prevJson.preview.previewDigest,
            confirmSend: true,
            confirmDuplicate: true,
          })
        );
        assert.equal(sendRes.status, 200);
        const sendJson = (await sendRes.json()) as {
          success: boolean;
          result: { deliveryStatus: string; deliveryStatusLabel: string; acceptedCount: number };
        };
        assert.equal(sendJson.success, true);
        assert.equal(sendJson.result.deliveryStatus, "SENT_SMTP");
        assert.equal(sendJson.result.deliveryStatusLabel, "Máy chủ đã nhận");
        assert.equal(sendJson.result.acceptedCount, 1);

        assert.equal(receivedEnvelopes.length, 1);
        assert.ok(receivedEnvelopes[0].rcptTo.some((r) => r.includes("owner.trial@mindx.edu.vn")));
        assert.ok(receivedEnvelopes[0].data.includes("text/csv"));
        assert.equal(receivedEnvelopes[0].data.includes("Nguyễn Bảo Nam"), false);
      } finally {
        await new Promise<void>((resolve) => smtpServer.close(() => resolve()));
      }

      // (c) Guard WATERMARK_LAG (guard > DB rows) & MISSING guard file both fail closed 423!
      const guardPath = resolveOutboundDispatchGuardPath();
      const savedGuardJson = fs.readFileSync(guardPath, "utf8");
      const parsedGuard = JSON.parse(savedGuardJson) as {
        watermarks: { emailAuditCount: number; emailAuditMaxId: number };
      };
      parsedGuard.watermarks.emailAuditCount += 50;
      parsedGuard.watermarks.emailAuditMaxId += 50;
      fs.writeFileSync(guardPath, JSON.stringify(parsedGuard, null, 2), "utf8");
      assert.throws(
        () =>
          buildTeacherEmailPreview({
            centerCode: CENTER,
            teacherKey: "id:t-01",
          }),
        (err: unknown) =>
          err instanceof AdminEmailServiceError &&
          err.statusCode === 423 &&
          err.code === "OUTBOUND_DISPATCH_GUARD_LOCKED"
      );

      fs.unlinkSync(guardPath);
      assert.throws(
        () =>
          buildTeacherEmailPreview({
            centerCode: CENTER,
            teacherKey: "id:t-01",
          }),
        (err: unknown) =>
          err instanceof AdminEmailServiceError &&
          err.statusCode === 423 &&
          err.code === "OUTBOUND_DISPATCH_GUARD_LOCKED"
      );
      fs.writeFileSync(guardPath, savedGuardJson, "utf8");
    }
  );

  // =========================================================================
  // T15 (P1-3): Tier-2 VERIFIED_USERNAME teacher passes BOTH single & batch preview/send cleanly (and fails closed if deactivated)
  // =========================================================================
  await testCase(
    "T15 (P1-3): Tier-2 VERIFIED_USERNAME teacher passes single & batch preview/send and fails closed if deactivated",
    async () => {
      setSmtpEnv({
        host: "smtp.test.mindx.local",
        port: "587",
        username: "ops.sender@mindx.edu.vn",
        password: "abcd efgh ijkl mnop",
        from: "MindX Ops <ops.sender@mindx.edu.vn>",
        useTls: "starttls",
        trialTo: "owner.trial@mindx.edu.vn",
        managerAllowlist: "mgr1@mindx.edu.vn, mgr2@mindx.edu.vn",
      });

      const tTier2Iso = "2026-12-26T11:10:00.000Z";
      // Snapshot canonicalized Tier-2 teacherKey to "id:t-tier2-user" with identityStatus "VERIFIED_USERNAME"
      const tier2Prev = buildTeacherEmailPreview({
        centerCode: CENTER,
        teacherKey: "id:t-tier2-user",
        nowIso: tTier2Iso,
      });
      assert.equal(tier2Prev.canSend, true);
      assert.equal(tier2Prev.identityStatus, "VERIFIED_USERNAME");
      assert.equal(tier2Prev.recipientSha256, sha256Hex("ha.lt@mindx.edu.vn"));

      const sentTo: string[] = [];
      const tier2Send = await sendTeacherReminderEmail({
        centerCode: CENTER,
        teacherKey: "id:t-tier2-user",
        previewToken: tier2Prev.previewToken,
        expectedPreviewDigest: tier2Prev.previewDigest,
        confirmSend: true,
        nowIso: tTier2Iso,
        transportOverride: {
          async sendMail(msg) {
            sentTo.push(...msg.to);
            return { accepted: [...msg.to], rejected: [] };
          },
        },
      });
      assert.equal(tier2Send.deliveryStatus, "SENT_SMTP");
      assert.deepEqual(sentTo, ["ha.lt@mindx.edu.vn"]);

      // Batch preview & send for Tier-2 teacher also succeeds cleanly!
      const tier2BatchPrev = buildBatchTeacherEmailPreview({
        centerCode: CENTER,
        teacherKeys: ["id:t-tier2-user"],
        nowIso: tTier2Iso,
      });
      assert.equal(tier2BatchPrev.eligibleCount, 1);
      assert.equal(tier2BatchPrev.items[0].eligible, true);
      assert.equal(tier2BatchPrev.items[0].identityStatus, "VERIFIED_USERNAME");

      const tier2BatchSend = await sendBatchTeacherReminderEmails({
        centerCode: CENTER,
        teacherKeys: ["id:t-tier2-user"],
        previewToken: tier2BatchPrev.previewToken,
        expectedPreviewDigest: tier2BatchPrev.previewDigest,
        confirmSend: true,
        confirmDuplicate: true,
        nowIso: tTier2Iso,
        transportOverride: {
          async sendMail(msg) {
            return { accepted: [...msg.to], rejected: [] };
          },
        },
      });
      assert.equal(tier2BatchSend.sentCount, 1);
      assert.equal(tier2BatchSend.deliveryStatus, "SENT_SMTP");

      // Deactivating the Tier-2 teacher in live directory MUST fail closed (422)!
      adminCenterRepo.replaceTeacherDirectory(
        CENTER,
        "dir-run-tier2-inactive",
        directoryEntries.map((d) =>
          d.lmsTeacherId === "t-tier2-user" ? { ...d, isActive: false } : d
        ),
        { directoryComplete: true }
      );
      assert.throws(
        () =>
          buildTeacherEmailPreview({
            centerCode: CENTER,
            teacherKey: "id:t-tier2-user",
            nowIso: tTier2Iso,
          }),
        (err: unknown) =>
          err instanceof AdminEmailServiceError && err.statusCode === 422
      );

      // Restore active directory
      adminCenterRepo.replaceTeacherDirectory(CENTER, "dir-run-restore", directoryEntries, {
        directoryComplete: true,
      });
    }
  );

  // =========================================================================
  // T16 (P1-2): Trailing '.' & '%2B' URL-encoded email redaction + sender extraSecrets (0 raw emails in SQLite & API)
  // =========================================================================
  await testCase(
    "T16 (P1-2): Trailing punctuation '.'/'...'/'-' & '%2B' URL-encoded email redaction + sender extraSecrets -> 0 raw emails in SQLite",
    async () => {
      // Direct redactor checks for trailing '.', '...', '-', and URL-encoded '%2B'
      assert.equal(
        redactEmailAddresses("Sent from ops.sender@mindx.edu.vn."),
        "Sent from [REDACTED_EMAIL]."
      );
      assert.equal(
        redactEmailAddresses("https://mail.google.com/?to=gv%2Btest%40mindx.edu.vn."),
        "https://mail.google.com/?to=[REDACTED_EMAIL]."
      );
      assert.equal(
        redactEmailAddresses("Failed for teacher.x@mindx.edu.vn... retry-soon@mindx.edu.vn-"),
        "Failed for [REDACTED_EMAIL]... [REDACTED_EMAIL]-"
      );

      const tRedactIso = "2026-12-26T11:20:00.000Z";
      const prevT5 = buildTeacherEmailPreview({
        centerCode: CENTER,
        teacherKey: "id:t-05",
        nowIso: tRedactIso,
      });

      const dropWithPunctuationTransport: AdminEmailTransport = {
        async sendMail() {
          throw new Error(
            "Connection reset after DATA while sending from ops.sender@mindx.edu.vn. Ref=https://mail.google.com/?to=gv%2Btest%40mindx.edu.vn."
          );
        },
      };

      const res = await sendTeacherReminderEmail({
        centerCode: CENTER,
        teacherKey: "id:t-05",
        previewToken: prevT5.previewToken,
        expectedPreviewDigest: prevT5.previewDigest,
        confirmSend: true,
        nowIso: tRedactIso,
        transportOverride: dropWithPunctuationTransport,
      });
      assert.equal(res.deliveryStatus, "UNKNOWN");
      const auditUuid = res.auditUuid!;

      // Reconcile with a note containing a raw email ending with a sentence period!
      const reconciled = reconcileAdminEmailAudit({
        auditUuid,
        resolvedStatus: "RECONCILED_CONFIRMED_NOT_SENT",
        reconcileNote:
          "Đã kiểm tra hộp thư Sent, chưa thấy thư gửi tới nguyenvana@mindx.edu.vn.",
        reconciledBy: "owner",
        nowIso: tRedactIso,
      });
      assert.equal(reconciled.deliveryStatus, "RECONCILED_CONFIRMED_NOT_SENT");

      // Inspect raw SQLite row — MUST contain 0 raw emails!
      const rawRow = adminCenterRepo.getEmailAuditLogByUuid(auditUuid)!;
      const serialized = JSON.stringify(rawRow);
      for (const rawEmail of [
        "ops.sender@mindx.edu.vn",
        "gv%2Btest%40mindx.edu.vn",
        "nguyenvana@mindx.edu.vn",
        "@mindx.edu.vn",
      ]) {
        assert.equal(
          serialized.includes(rawEmail),
          false,
          `SQLite admin_email_audit_logs MUST NOT contain raw email '${rawEmail}'`
        );
      }

      // Inspect toAdminEmailErrorResponsePayload — MUST redact sender & trailing-dot emails!
      const errPayload = toAdminEmailErrorResponsePayload(
        new Error("Error sending from ops.sender@mindx.edu.vn. Link https://mail.google.com/?to=gv%2Btest%40mindx.edu.vn.")
      );
      const errJson = JSON.stringify(errPayload.body);
      assert.equal(errJson.includes("ops.sender@mindx.edu.vn"), false);
      assert.equal(errJson.includes("gv%2Btest%40mindx.edu.vn"), false);
    }
  );

  // =========================================================================
  // T17 (P2-1): Late SMTP timeout after reconcileAdminEmailAudit preserves RECONCILED_CONFIRMED_SENT & 24h status
  // =========================================================================
  await testCase(
    "T17 (P2-1): Late SMTP timeout after operator reconcile preserves RECONCILED_CONFIRMED_SENT & 24h status",
    async () => {
      const tLateIso = "2026-12-26T11:30:00.000Z";
      const prevT4 = buildTeacherEmailPreview({
        centerCode: CENTER,
        teacherKey: "id:t-04",
        nowIso: tLateIso,
      });

      let rejectHungSmtp!: (err: Error) => void;
      let smtpStartedResolve!: () => void;
      const smtpStarted = new Promise<void>((r) => {
        smtpStartedResolve = r;
      });

      const hungTransport: AdminEmailTransport = {
        sendMail() {
          smtpStartedResolve();
          return new Promise<AdminEmailTransportResult>((_resolve, reject) => {
            rejectHungSmtp = reject;
          });
        },
      };

      const inFlightSendPromise = sendTeacherReminderEmail({
        centerCode: CENTER,
        teacherKey: "id:t-04",
        previewToken: prevT4.previewToken,
        expectedPreviewDigest: prevT4.previewDigest,
        confirmSend: true,
        confirmDuplicate: true,
        nowIso: tLateIso,
        transportOverride: hungTransport,
      });

      // Wait until SENDING row is committed and transport.sendMail has started
      await smtpStarted;
      const unresolvedNow = adminCenterRepo.listUnresolvedEmailAudits(CENTER);
      const sendingRow = unresolvedNow.find(
        (r) => r.targetKey === "id:t-04" && r.deliveryStatus === "SENDING"
      );
      assert.ok(sendingRow, "Expected in-flight SENDING audit row in SQLite");

      // Item #3: Reconcile via service/API while actively sending in THIS process MUST fail with 409 EMAIL_AUDIT_STILL_SENDING!
      assert.throws(
        () =>
          reconcileAdminEmailAudit({
            auditUuid: sendingRow.auditUuid,
            resolvedStatus: "RECONCILED_CONFIRMED_SENT",
            reconcileNote: "Thử đối chiếu trong khi đang gửi",
            reconciledBy: "owner",
            nowIso: tLateIso,
          }),
        (err: unknown) =>
          err instanceof AdminEmailServiceError &&
          err.statusCode === 409 &&
          err.code === "EMAIL_AUDIT_STILL_SENDING",
        "Item #3: Active in-flight SENDING audit must reject reconcile with 409 EMAIL_AUDIT_STILL_SENDING"
      );

      // P2-1: Simulate cross-process/direct DB reconcile as RECONCILED_CONFIRMED_SENT before the hung SMTP socket finally times out
      const rec = adminCenterRepo.reconcileEmailAudit({
        auditUuid: sendingRow.auditUuid,
        resolvedStatus: "RECONCILED_CONFIRMED_SENT",
        reconcileNote: "Đã xác minh trong hộp thư Sent Gmail là đã gửi thành công",
        reconciledBy: "owner",
        acceptedCount: 1,
        nowIso: tLateIso,
      });
      assert.equal(rec.deliveryStatus, "RECONCILED_CONFIRMED_SENT");
      assert.ok(rec.reconciledAt);

      // Now the hung SMTP socket finally times out and rejects!
      rejectHungSmtp(new Error("ETIMEDOUT: connection timed out after 30000ms"));
      const finalOutcome = await inFlightSendPromise;

      // Must preserve RECONCILED_CONFIRMED_SENT in BOTH SQLite AND returned outcome!
      const persisted = adminCenterRepo.getEmailAuditLogByUuid(sendingRow.auditUuid)!;
      assert.equal(persisted.deliveryStatus, "RECONCILED_CONFIRMED_SENT");
      assert.ok(persisted.reconciledAt);
      assert.equal(finalOutcome.deliveryStatus, "RECONCILED_CONFIRMED_SENT");
      assert.equal(finalOutcome.success, true);

      // Must NOT reappear as unresolved, and 24h recent reminder map MUST remain populated!
      const unresolvedAfter = adminCenterRepo.listUnresolvedEmailAudits(CENTER);
      assert.equal(
        unresolvedAfter.some((r) => r.auditUuid === sendingRow.auditUuid),
        false
      );
      const recent24h = adminCenterRepo.listRecentTeacherReminderTimestamps(
        CENTER,
        86_400,
        tLateIso
      );
      assert.ok(recent24h["id:t-04"], "24h recent reminder status MUST be preserved");
    }
  );

  // =========================================================================
  // T17B (Item #3 v3.9.69): Active SENDING blocks reconcile (409) & prevents double send; late SENT_SMTP contradicts RECONCILED_CONFIRMED_NOT_SENT -> reopens UNKNOWN
  // =========================================================================
  await testCase(
    "T17B (Item #3): Active in-flight SENDING returns 409 EMAIL_AUDIT_STILL_SENDING (1 SMTP delivery) & late SENT_SMTP after RECONCILED_CONFIRMED_NOT_SENT reopens UNKNOWN",
    async () => {
      const t3Iso = "2026-12-26T11:40:00.000Z";
      const prevA = buildTeacherEmailPreview({
        centerCode: CENTER,
        teacherKey: "id:t-05",
        nowIso: t3Iso,
      });
      const prevB = buildTeacherEmailPreview({
        centerCode: CENTER,
        teacherKey: "id:t-05",
        nowIso: t3Iso,
      });

      let totalDeliveries = 0;
      let startedResolve!: () => void;
      const started = new Promise<void>((r) => {
        startedResolve = r;
      });
      let finishResolve!: () => void;
      const allowFinish = new Promise<void>((r) => {
        finishResolve = r;
      });

      const delayedTransport: AdminEmailTransport = {
        async sendMail(msg) {
          totalDeliveries += 1;
          startedResolve();
          await allowFinish;
          return { accepted: [...msg.to], rejected: [] };
        },
      };

      const sendPromise1 = sendTeacherReminderEmail({
        centerCode: CENTER,
        teacherKey: "id:t-05",
        previewToken: prevA.previewToken,
        expectedPreviewDigest: prevA.previewDigest,
        confirmSend: true,
        confirmDuplicate: true,
        nowIso: t3Iso,
        transportOverride: delayedTransport,
      });

      await started;

      // (a) GET /api/admin-center/email/reconcile marks row activelySending === true
      const listDuringSend = await reconcileRoute.GET(
        makeLocalGetRequest(`/api/admin-center/email/reconcile?centerCode=${CENTER}`)
      );
      assert.equal(listDuringSend.status, 200);
      const listDuringJson = (await listDuringSend.json()) as {
        unresolvedAudits: Array<{ auditUuid: string; targetKey: string; deliveryStatus: string; activelySending?: boolean }>;
      };
      const activeRow = listDuringJson.unresolvedAudits.find(
        (a) => a.targetKey === "id:t-05" && a.deliveryStatus === "SENDING"
      );
      assert.ok(activeRow, "Expected active SENDING row in GET /reconcile");
      assert.equal(activeRow.activelySending, true, "Item #3: activelySending must be true while SMTP in-flight");

      // POST /reconcile while in-flight MUST reject with 409 EMAIL_AUDIT_STILL_SENDING!
      const recInFlightRes = await reconcileRoute.POST(
        makeLocalJsonRequest("/api/admin-center/email/reconcile", {
          auditUuid: activeRow.auditUuid,
          resolvedStatus: "RECONCILED_CONFIRMED_NOT_SENT",
          reconcileNote: "Thử đánh chưa gửi khi đang gửi thật",
        })
      );
      assert.equal(recInFlightRes.status, 409);
      const recInFlightJson = (await recInFlightRes.json()) as Record<string, unknown>;
      assert.equal(recInFlightJson.errorCode, "EMAIL_AUDIT_STILL_SENDING");

      // Second concurrent send for same teacher MUST be blocked with 409 UNRESOLVED_EMAIL_PENDING_RECONCILE!
      await assert.rejects(
        () =>
          sendTeacherReminderEmail({
            centerCode: CENTER,
            teacherKey: "id:t-05",
            previewToken: prevB.previewToken,
            expectedPreviewDigest: prevB.previewDigest,
            confirmSend: true,
            confirmDuplicate: true,
            nowIso: t3Iso,
            transportOverride: delayedTransport,
          }),
        (err: unknown) =>
          err instanceof AdminEmailServiceError &&
          err.statusCode === 409 &&
          err.code === "UNRESOLVED_EMAIL_PENDING_RECONCILE"
      );

      // Let first SMTP send complete cleanly -> exactly 1 delivery!
      finishResolve();
      const firstOutcome = await sendPromise1;
      assert.equal(firstOutcome.deliveryStatus, "SENT_SMTP");
      assert.equal(firstOutcome.success, true);
      assert.equal(totalDeliveries, 1, "Total SMTP deliveries MUST be exactly 1");

      // (b) Defense-in-depth contradiction: DB row reconciled RECONCILED_CONFIRMED_NOT_SENT
      //     followed by late SMTP SENT_SMTP MUST reopen row to UNKNOWN (reconciledAt === null) preserving BOTH evidences!
      const prevContradict = buildTeacherEmailPreview({
        centerCode: CENTER,
        teacherKey: "id:t-05",
        nowIso: t3Iso,
      });
      let contradictStartedResolve!: () => void;
      const contradictStarted = new Promise<void>((r) => {
        contradictStartedResolve = r;
      });
      let contradictFinishResolve!: () => void;
      const contradictAllowFinish = new Promise<void>((r) => {
        contradictFinishResolve = r;
      });

      const contradictPromise = sendTeacherReminderEmail({
        centerCode: CENTER,
        teacherKey: "id:t-05",
        previewToken: prevContradict.previewToken,
        expectedPreviewDigest: prevContradict.previewDigest,
        confirmSend: true,
        confirmDuplicate: true,
        nowIso: t3Iso,
        transportOverride: {
          async sendMail(msg) {
            contradictStartedResolve();
            await contradictAllowFinish;
            return { accepted: [...msg.to], rejected: [] };
          },
        },
      });

      await contradictStarted;
      const contradictSending = adminCenterRepo
        .listUnresolvedEmailAudits(CENTER)
        .find((r) => r.targetKey === "id:t-05" && r.deliveryStatus === "SENDING")!;
      assert.ok(contradictSending);

      const priorManualNote = "Đã kiểm tra nhầm hộp thư Sent lúc 11:40 — ghi nhận chưa gửi";
      // Simulate cross-process DB reconcile as RECONCILED_CONFIRMED_NOT_SENT before late SMTP 250 OK arrives!
      adminCenterRepo.reconcileEmailAudit({
        auditUuid: contradictSending.auditUuid,
        resolvedStatus: "RECONCILED_CONFIRMED_NOT_SENT",
        reconcileNote: priorManualNote,
        reconciledBy: "other-process-operator",
        acceptedCount: 0,
        nowIso: t3Iso,
      });

      // Late SMTP 250 OK arrives!
      contradictFinishResolve();
      const contradictOutcome = await contradictPromise;
      assert.equal(
        contradictOutcome.deliveryStatus,
        "UNKNOWN",
        `Item #3b: Late SENT_SMTP after RECONCILED_CONFIRMED_NOT_SENT must reopen UNKNOWN, got ${contradictOutcome.deliveryStatus}`
      );
      assert.equal(contradictOutcome.success, false);
      assert.equal(contradictOutcome.errorCode, "LATE_SMTP_CONFLICT");

      const reopenedRow = adminCenterRepo.getEmailAuditLogByUuid(contradictSending.auditUuid)!;
      assert.equal(reopenedRow.deliveryStatus, "UNKNOWN");
      assert.equal(reopenedRow.reconciledAt, null, "reconciledAt MUST be cleared when reopened to UNKNOWN");
      assert.equal(reopenedRow.reconciledBy, null);
      assert.equal(reopenedRow.acceptedCount, 1);
      assert.ok(
        String(reopenedRow.errorMessage || "").includes("[LATE_SMTP_CONFLICT]"),
        `Expected [LATE_SMTP_CONFLICT] in errorMessage, got: ${reopenedRow.errorMessage}`
      );
      assert.ok(
        String(reopenedRow.errorMessage || "").includes(priorManualNote),
        `Expected prior reconcileNote preserved in errorMessage, got: ${reopenedRow.errorMessage}`
      );
      // Cleanly re-reconcile the reopened conflict row so subsequent tests stay unblocked for t-05
      const reReconciled = reconcileAdminEmailAudit({
        auditUuid: contradictSending.auditUuid,
        resolvedStatus: "RECONCILED_CONFIRMED_SENT",
        reconcileNote: "Đã xác nhận lại trong Sent: máy chủ SMTP thực sự đã gửi thành công",
        reconciledBy: "owner",
        nowIso: t3Iso,
      });
      assert.equal(reReconciled.deliveryStatus, "RECONCILED_CONFIRMED_SENT");
    }
  );

  // =========================================================================
  // T18 (P1-1): 423 guardStatus + POST /api/system/db-backup INIT_OUTBOUND_GUARD & UNLOCK_OUTBOUND_GUARD unblocks preview/send
  // =========================================================================
  await testCase(
    "T18 (P1-1): 423 guardStatus + POST /api/system/db-backup INIT_OUTBOUND_GUARD & UNLOCK_OUTBOUND_GUARD unblocks preview/send",
    async () => {
      const guardPath = resolveOutboundDispatchGuardPath();

      // (a) Delete guard -> teacher-preview returns HTTP 423 with guardStatus === "MISSING"
      fs.unlinkSync(guardPath);
      const missingRes = await teacherPreviewRoute.POST(
        makeLocalJsonRequest("/api/admin-center/email/teacher-preview", {
          centerCode: CENTER,
          teacherKey: "id:t-01",
        })
      );
      assert.equal(missingRes.status, 423);
      const missingJson = (await missingRes.json()) as Record<string, unknown>;
      assert.equal(missingJson.errorCode, "OUTBOUND_DISPATCH_GUARD_LOCKED");
      assert.equal(missingJson.guardStatus, "MISSING");

      // (b) Explicit operator INIT_OUTBOUND_GUARD via POST /api/system/db-backup -> unlocks!
      const initRes = await dbBackupRoute.POST(
        makeLocalJsonRequest("/api/system/db-backup", {
          action: "INIT_OUTBOUND_GUARD",
          confirmInitialized: true,
          initializedBy: "test-owner",
        })
      );
      assert.equal(initRes.status, 200);
      const initJson = (await initRes.json()) as {
        success: boolean;
        guard: { allowed: boolean; status: string };
      };
      assert.equal(initJson.success, true);
      assert.equal(initJson.guard.allowed, true);
      assert.equal(initJson.guard.status, "ALLOWED");

      // Preview now succeeds (HTTP 200)!
      const afterInitRes = await teacherPreviewRoute.POST(
        makeLocalJsonRequest("/api/admin-center/email/teacher-preview", {
          centerCode: CENTER,
          teacherKey: "id:t-01",
        })
      );
      assert.equal(afterInitRes.status, 200);

      // (c) Engage restore lock -> teacher-preview returns HTTP 423 with guardStatus === "LOCKED"
      lockOutboundDispatchForRestore({
        reason: "Khôi phục bản sao lưu kiểm định P1-1",
        restoredFromBackup: "mindx_bot-test.db",
      });
      const lockedRes = await teacherPreviewRoute.POST(
        makeLocalJsonRequest("/api/admin-center/email/teacher-preview", {
          centerCode: CENTER,
          teacherKey: "id:t-01",
        })
      );
      assert.equal(lockedRes.status, 423);
      const lockedJson = (await lockedRes.json()) as Record<string, unknown>;
      assert.equal(lockedJson.errorCode, "OUTBOUND_DISPATCH_GUARD_LOCKED");
      assert.equal(lockedJson.guardStatus, "LOCKED");

      // (d) Explicit operator UNLOCK_OUTBOUND_GUARD via POST /api/system/db-backup -> unlocks!
      const unlockRes = await dbBackupRoute.POST(
        makeLocalJsonRequest("/api/system/db-backup", {
          action: "UNLOCK_OUTBOUND_GUARD",
          confirmReconciled: true,
          reconciledBy: "test-owner",
          reconcileNote: "Đã đối chiếu toàn bộ email đã gửi sau khôi phục DB",
        })
      );
      assert.equal(unlockRes.status, 200);
      const unlockJson = (await unlockRes.json()) as {
        success: boolean;
        guard: { allowed: boolean; status: string };
      };
      assert.equal(unlockJson.success, true);
      assert.equal(unlockJson.guard.allowed, true);
      assert.equal(unlockJson.guard.status, "ALLOWED");

      // Preview now succeeds (HTTP 200) again!
      const afterUnlockRes = await teacherPreviewRoute.POST(
        makeLocalJsonRequest("/api/admin-center/email/teacher-preview", {
          centerCode: CENTER,
          teacherKey: "id:t-01",
        })
      );
      assert.equal(afterUnlockRes.status, 200);
    }
  );

  // =========================================================================
  // T18B (BUG #1): Global Emergency Stop (taskQueue.stopQueue) & route STOP action with caller batchUuid halt batch
  // =========================================================================
  await testCase(
    "T18B (BUG #1): taskQueue.stopQueue() & batch-send route { action: 'STOP', batchUuid } stop emails #2 & #3 immediately",
    async () => {
      setSmtpEnv({
        host: "smtp.test.mindx.local",
        port: "587",
        username: "ops.sender@mindx.edu.vn",
        password: "abcd efgh ijkl mnop",
        from: "MindX Ops <ops.sender@mindx.edu.vn>",
        useTls: "starttls",
        trialTo: "owner.trial@mindx.edu.vn",
        managerAllowlist: "mgr1@mindx.edu.vn, mgr2@mindx.edu.vn",
      });

      const tStopIso = "2026-12-26T12:00:00.000Z";

      // (i) Global Emergency Stop (`taskQueue.stopQueue()`) triggered after email #1 stops emails #2 & #3
      const prevGlobalStop = buildBatchTeacherEmailPreview({
        centerCode: CENTER,
        teacherKeys: ["id:t-04", "id:t-05", "id:t-06"],
        nowIso: tStopIso,
      });
      assert.equal(prevGlobalStop.eligibleCount, 3);

      const deliveredGlobalStop: string[] = [];
      let globalStopRes: Awaited<ReturnType<typeof sendBatchTeacherReminderEmails>>;
      try {
        globalStopRes = await sendBatchTeacherReminderEmails({
          centerCode: CENTER,
          teacherKeys: ["id:t-04", "id:t-05", "id:t-06"],
          previewToken: prevGlobalStop.previewToken,
          expectedPreviewDigest: prevGlobalStop.previewDigest,
          confirmSend: true,
          confirmDuplicate: true,
          nowIso: tStopIso,
          transportOverride: {
            async sendMail(msg) {
              deliveredGlobalStop.push(...msg.to);
              // Trigger global Stop Bot right after email #1 completes
              taskQueue.stopQueue();
              return { accepted: [...msg.to], rejected: [] };
            },
          },
        });
      } finally {
        taskQueue.resumeQueue();
      }

      assert.equal(deliveredGlobalStop.length, 1, "Only email #1 may be sent after global Stop Bot");
      assert.equal(globalStopRes.sentCount, 1);
      assert.equal(globalStopRes.skippedCount, 2);
      assert.equal(globalStopRes.stoppedEarly, true);
      assert.equal(globalStopRes.errorCode, "BATCH_STOPPED_BY_OPERATOR");
      assert.equal(globalStopRes.items?.[1]?.skipped, true);
      assert.equal(globalStopRes.items?.[1]?.errorCode, "BATCH_STOPPED_BY_OPERATOR");
      assert.equal(globalStopRes.items?.[2]?.skipped, true);
      assert.equal(globalStopRes.items?.[2]?.errorCode, "BATCH_STOPPED_BY_OPERATOR");

      // (i-b) Global Stop Bot already active BEFORE email #1 halts entire batch (0 sent, 3 skipped)
      const prevPreGlobalStop = buildBatchTeacherEmailPreview({
        centerCode: CENTER,
        teacherKeys: ["id:t-04", "id:t-05", "id:t-06"],
        nowIso: tStopIso,
      });
      let preGlobalSmtpCalls = 0;
      let preGlobalRes: Awaited<ReturnType<typeof sendBatchTeacherReminderEmails>>;
      try {
        taskQueue.stopQueue();
        preGlobalRes = await sendBatchTeacherReminderEmails({
          centerCode: CENTER,
          teacherKeys: ["id:t-04", "id:t-05", "id:t-06"],
          previewToken: prevPreGlobalStop.previewToken,
          expectedPreviewDigest: prevPreGlobalStop.previewDigest,
          confirmSend: true,
          confirmDuplicate: true,
          nowIso: tStopIso,
          transportOverride: {
            async sendMail(msg) {
              preGlobalSmtpCalls += 1;
              return { accepted: [...msg.to], rejected: [] };
            },
          },
        });
      } finally {
        taskQueue.resumeQueue();
      }
      assert.equal(preGlobalSmtpCalls, 0);
      assert.equal(preGlobalRes.sentCount, 0);
      assert.equal(preGlobalRes.skippedCount, 3);
      assert.equal(preGlobalRes.stoppedEarly, true);

      // (ii) Calling POST /api/admin-center/email/batch-send with { action: "STOP", batchUuid }
      // stops an in-flight batch sent through batch-send/route.ts with that caller-supplied batchUuid!
      const receivedBatchEnvelopes: { rcptTo: string[] }[] = [];
      let resolveFirstInFlight!: () => void;
      const firstMailInFlight = new Promise<void>((r) => {
        resolveFirstInFlight = r;
      });
      let releaseFirstReply!: () => void;
      const allowFirstReply = new Promise<void>((r) => {
        releaseFirstReply = r;
      });

      const batchStopSmtpServer = net.createServer((socket) => {
        let state: "CMD" | "DATA" | "AUTH_USER" | "AUTH_PASS" = "CMD";
        let buffer = "";
        let currentRcpt: string[] = [];
        socket.write("220 fake.batchstop.local ESMTP Ready\r\n");

        socket.on("data", (chunk) => {
          buffer += chunk.toString("utf8");
          while (true) {
            if (state === "DATA") {
              const endIdx = buffer.indexOf("\r\n.\r\n");
              if (endIdx === -1) break;
              buffer = buffer.slice(endIdx + 5);
              const envIdx = receivedBatchEnvelopes.length;
              receivedBatchEnvelopes.push({ rcptTo: [...currentRcpt] });
              currentRcpt = [];
              state = "CMD";
              if (envIdx === 0) {
                resolveFirstInFlight();
                void allowFirstReply.then(() => {
                  socket.write("250 2.0.0 OK queued\r\n");
                });
                return;
              }
              socket.write("250 2.0.0 OK queued\r\n");
              continue;
            }
            const nlIdx = buffer.indexOf("\r\n");
            if (nlIdx === -1) break;
            const line = buffer.slice(0, nlIdx);
            buffer = buffer.slice(nlIdx + 2);
            const upper = line.toUpperCase();

            if (state === "AUTH_USER") {
              state = "AUTH_PASS";
              socket.write("334 UGFzc3dvcmQ6\r\n");
            } else if (state === "AUTH_PASS") {
              state = "CMD";
              socket.write("235 2.7.0 Authentication successful\r\n");
            } else if (upper.startsWith("EHLO") || upper.startsWith("HELO")) {
              socket.write("250-fake.batchstop.local\r\n250 AUTH PLAIN LOGIN\r\n");
            } else if (upper.startsWith("AUTH PLAIN")) {
              socket.write("235 2.7.0 Authentication successful\r\n");
            } else if (upper.startsWith("AUTH LOGIN")) {
              state = "AUTH_USER";
              socket.write("334 VXNlcm5hbWU6\r\n");
            } else if (upper.startsWith("MAIL FROM:")) {
              socket.write("250 2.1.0 OK\r\n");
            } else if (upper.startsWith("RCPT TO:")) {
              currentRcpt.push(line.slice(8).trim());
              socket.write("250 2.1.5 OK\r\n");
            } else if (upper === "DATA") {
              state = "DATA";
              socket.write("354 End data with <CR><LF>.<CR><LF>\r\n");
            } else if (upper === "QUIT") {
              socket.write("221 2.0.0 Bye\r\n");
              socket.end();
              return;
            } else {
              socket.write("250 OK\r\n");
            }
          }
        });
      });

      await new Promise<void>((resolve) => {
        batchStopSmtpServer.listen(0, "127.0.0.1", () => resolve());
      });
      const smtpAddr = batchStopSmtpServer.address();
      assert.ok(smtpAddr && typeof smtpAddr === "object");

      try {
        setSmtpEnv({
          host: "127.0.0.1",
          port: String(smtpAddr.port),
          username: "local-ops@mindx.edu.vn",
          password: "abcd efgh ijkl mnop",
          from: "MindX Local <local-ops@mindx.edu.vn>",
          useTls: "false",
          trialTo: "owner.trial@mindx.edu.vn",
          managerAllowlist: "mgr1@mindx.edu.vn, mgr2@mindx.edu.vn",
        });

        const routePrevRes = await batchPreviewRoute.POST(
          makeLocalJsonRequest("/api/admin-center/email/batch-preview", {
            centerCode: CENTER,
            teacherKeys: ["id:t-04", "id:t-05", "id:t-06"],
          })
        );
        assert.equal(routePrevRes.status, 200);
        const routePrevJson = (await routePrevRes.json()) as {
          preview: ReturnType<typeof buildBatchTeacherEmailPreview>;
        };
        const callerBatchUuid = `batch_bug1_route_stop_${crypto.randomUUID()}`;

        const sendPromise = batchSendRoute.POST(
          makeLocalJsonRequest("/api/admin-center/email/batch-send", {
            centerCode: CENTER,
            teacherKeys: ["id:t-04", "id:t-05", "id:t-06"],
            previewToken: routePrevJson.preview.previewToken,
            expectedPreviewDigest: routePrevJson.preview.previewDigest,
            confirmSend: true,
            confirmDuplicate: true,
            batchUuid: callerBatchUuid,
          })
        );

        // Wait until email #1 is actively in SMTP DATA on our loopback server
        await firstMailInFlight;

        // Operator clicks Stop button -> POST { action: "STOP", batchUuid }
        const stopActionRes = await batchSendRoute.POST(
          makeLocalJsonRequest("/api/admin-center/email/batch-send", {
            action: "STOP",
            batchUuid: callerBatchUuid,
          })
        );
        assert.equal(stopActionRes.status, 200);
        const stopActionJson = (await stopActionRes.json()) as {
          success: boolean;
          stopped: boolean;
          batchUuid: string;
        };
        assert.equal(stopActionJson.success, true);
        assert.equal(stopActionJson.stopped, true);
        assert.equal(stopActionJson.batchUuid, callerBatchUuid);

        // Let email #1 receive 250 OK; emails #2 & #3 must be skipped!
        releaseFirstReply();
        const batchSendRes = await sendPromise;
        assert.equal(batchSendRes.status, 200);
        const batchSendJson = (await batchSendRes.json()) as {
          success: boolean;
          result: Awaited<ReturnType<typeof sendBatchTeacherReminderEmails>>;
        };
        assert.equal(batchSendJson.success, false);
        assert.equal(batchSendJson.result.batchUuid, callerBatchUuid);
        assert.equal(batchSendJson.result.sentCount, 1);
        assert.equal(batchSendJson.result.skippedCount, 2);
        assert.equal(batchSendJson.result.stoppedEarly, true);
        assert.equal(batchSendJson.result.errorCode, "BATCH_STOPPED_BY_OPERATOR");
        assert.equal(batchSendJson.result.items?.[1]?.errorCode, "BATCH_STOPPED_BY_OPERATOR");
        assert.equal(batchSendJson.result.items?.[2]?.errorCode, "BATCH_STOPPED_BY_OPERATOR");
        assert.equal(
          receivedBatchEnvelopes.length,
          1,
          "Loopback SMTP server must have received exactly 1 email before STOP halted emails #2 & #3"
        );

        // (ii-b) Pre-start race: STOP arrives right before batch-send starts -> 0 sent, 3 skipped, batchUuid cleaned up!
        const racePrevRes = await batchPreviewRoute.POST(
          makeLocalJsonRequest("/api/admin-center/email/batch-preview", {
            centerCode: CENTER,
            teacherKeys: ["id:t-04", "id:t-05", "id:t-06"],
          })
        );
        assert.equal(racePrevRes.status, 200);
        const racePrevJson = (await racePrevRes.json()) as {
          preview: ReturnType<typeof buildBatchTeacherEmailPreview>;
        };
        const preStopBatchUuid = `batch_bug1_prestop_${crypto.randomUUID()}`;
        const preStopActionRes = await batchSendRoute.POST(
          makeLocalJsonRequest("/api/admin-center/email/batch-send", {
            action: "STOP",
            batchUuid: preStopBatchUuid,
          })
        );
        assert.equal(preStopActionRes.status, 200);

        const raceSendRes = await batchSendRoute.POST(
          makeLocalJsonRequest("/api/admin-center/email/batch-send", {
            centerCode: CENTER,
            teacherKeys: ["id:t-04", "id:t-05", "id:t-06"],
            previewToken: racePrevJson.preview.previewToken,
            expectedPreviewDigest: racePrevJson.preview.previewDigest,
            confirmSend: true,
            confirmDuplicate: true,
            batchUuid: preStopBatchUuid,
          })
        );
        assert.equal(raceSendRes.status, 200);
        const raceSendJson = (await raceSendRes.json()) as {
          success: boolean;
          result: Awaited<ReturnType<typeof sendBatchTeacherReminderEmails>>;
        };
        assert.equal(raceSendJson.success, false);
        assert.equal(raceSendJson.result.sentCount, 0);
        assert.equal(raceSendJson.result.skippedCount, 3);
        assert.equal(raceSendJson.result.stoppedEarly, true);
        assert.equal(receivedBatchEnvelopes.length, 1, "Pre-start STOP must send 0 emails");

        // (ii-c) Oversized batchUuid (>128 chars) rejected with HTTP 400
        const hugeStopRes = await batchSendRoute.POST(
          makeLocalJsonRequest("/api/admin-center/email/batch-send", {
            action: "STOP",
            batchUuid: "x".repeat(129),
          })
        );
        assert.equal(hugeStopRes.status, 400);
      } finally {
        releaseFirstReply();
        await new Promise<void>((resolve) => batchStopSmtpServer.close(() => resolve()));
      }
    }
  );

  // =========================================================================
  // T19: Verify 0 real-data drift (100% SHA-256 intact)
  // =========================================================================
  await testCase("T19: 0 real-data drift (data/ 100% SHA-256 intact & no data/mindx_bot.db created)", () => {
    const realDataAfter = snapshotRealDataHashes();
    assert.equal(realDataAfter.size, realDataBefore.size);
    for (const [relPath, hashBefore] of realDataBefore.entries()) {
      assert.equal(
        realDataAfter.get(relPath),
        hashBefore,
        `Real data file drifted: ${relPath}`
      );
    }
    assert.equal(
      fs.existsSync(path.join(REAL_DATA_DIR, "mindx_bot.db")),
      realDbExistedBefore,
      "data/mindx_bot.db must NOT be created by isolated tests"
    );
  });

  // Close SQLite before deleting temp dir
  try {
    getDb().close();
  } catch {
    // ignore
  }

  console.log(`\nALL ĐỢT 2B EMAIL TESTS PASSED (${passedCount}/${passedCount}) — 0 REAL-DATA DRIFT!`);
}

runTests()
  .catch((err) => {
    console.error("TEST FAILED:", err);
    process.exitCode = 1;
  })
  .finally(() => {
    try {
      fs.rmSync(tempRoot, { recursive: true, force: true });
    } catch {
      // ignore cleanup error
    }
  });
