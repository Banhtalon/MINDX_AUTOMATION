import { normalizeVietnameseName } from "../utils/vietnamese-match";
import type {
  AdminClassRowDto,
  AdminInstructorSummaryDto,
} from "./admin-types";

function formatWeeklySessionMissingItems(cls: AdminClassRowDto): string[] {
  const items: string[] = [];
  const sn = cls.weeklyOps.evaluatedSessionNumber || cls.currentSessionNumber;

  if (cls.weeklyOps.attendanceStatus === "NOT_MARKED") {
    items.push(`Chưa điểm danh Buổi ${sn}`);
  } else if (cls.weeklyOps.attendanceStatus === "PARTIAL") {
    items.push(`Còn ${cls.weeklyOps.unmarkedCount} HV chưa điểm danh Buổi ${sn}`);
  }

  if (cls.weeklyOps.evaluatedSessionNumber > 0 && !cls.weeklyOps.hasSummaryAndHomework) {
    items.push(`Thiếu tổng kết buổi ${sn}`);
  }

  if (cls.weeklyOps.missingCommentStudentNames.length > 0) {
    items.push(
      `Thiếu nhận xét LMS ${cls.weeklyOps.missingCommentStudentNames.length} HV đi học Buổi ${sn}`
    );
  }

  if (cls.weeklyOps.isZaloLateOrMissing) {
    items.push(`Zalo NX: ${cls.weeklyOps.zaloStatus || "Chưa đạt/Muộn"}`);
  }
  if (cls.weeklyOps.isLmsLateOrMissing) {
    items.push(`LMS NX: ${cls.weeklyOps.lmsCheckStatus || "Chưa đạt/Muộn"}`);
  }

  if (
    cls.weeklyOps.checkpointAlert &&
    !cls.weeklyOps.checkpointAlert.isMakeupPendingOnly &&
    cls.weeklyOps.checkpointAlert.missingScoreCount > 0
  ) {
    items.push(cls.weeklyOps.checkpointAlert.message);
  }

  return items;
}

function formatClassOwnerMissingItems(cls: AdminClassRowDto): string[] {
  const items: string[] = [];

  if (cls.blockType === "CODING" && cls.btvnSummary.applicable) {
    if (cls.btvnSummary.ungradedCellsCount > 0) {
      items.push(
        `Còn ${cls.btvnSummary.ungradedCellsCount} bài BTVN chờ chấm (Buổi ${cls.btvnSummary.ungradedSessions.join(", ") || "?"})`
      );
    }
    if (cls.btvnSummary.lowSubmissionWarning) {
      items.push(
        `Tỉ lệ nộp BTVN thấp (${cls.btvnSummary.submissionRatePercent}%)`
      );
    }
  }

  if (cls.spckAudit.applicable && !cls.spckAudit.dataUnavailable) {
    if (cls.spckAudit.totalMissingUploads > 0) {
      const isLegoCluster = Boolean(
        cls.spckAudit.slots?.["13"]?.isLegoCluster1314 ||
          cls.spckAudit.slots?.["14"]?.isLegoCluster1314
      );
      const rangeLabel = isLegoCluster ? "B13–14" : "B12–14";
      items.push(
        `SPCK còn thiếu ${cls.spckAudit.totalMissingUploads} lượt nộp (${rangeLabel})`
      );
    }
    if (cls.spckAudit.totalMissingTeacherComments > 0) {
      items.push(
        `Thiếu ${cls.spckAudit.totalMissingTeacherComments} nhận xét SPCK của GV`
      );
    }
  }

  if (
    cls.spckTasks.eligibleGt9 &&
    cls.spckTasks.taskStatus !== "READY" &&
    cls.spckTasks.taskStatus !== "NOT_ELIGIBLE"
  ) {
    const label =
      cls.spckTasks.taskStatus === "MISSING_PROJECT"
        ? "Chưa tạo Dự án SPCK trên Teaching"
        : `Mới có ${cls.spckTasks.taskCount}/5 nhiệm vụ SPCK trên Teaching`;
    items.push(label);
  }

  const makeupDebts = cls.earlyWarnings.filter((w) => w.type === "MAKEUP_DEBT");
  if (makeupDebts.length > 0) {
    items.push(`Có ${makeupDebts.length} ca học bù cần xử lý`);
  }

  return items;
}

function formatMissingItemsForClass(cls: AdminClassRowDto): string[] {
  return [
    ...formatWeeklySessionMissingItems(cls),
    ...formatClassOwnerMissingItems(cls),
  ];
}

interface TeacherAssignmentBucketItem {
  cls: AdminClassRowDto;
  includeWeekly: boolean;
  includeOwner: boolean;
  isSubstituteSessionOnly?: boolean;
}

function formatBucketActionItems(bucket: TeacherAssignmentBucketItem): string[] {
  const weekly = bucket.includeWeekly
    ? formatWeeklySessionMissingItems(bucket.cls)
    : [];
  const owner = bucket.includeOwner
    ? formatClassOwnerMissingItems(bucket.cls)
    : [];
  return [...weekly, ...owner];
}

function buildTeacherZaloReminderFromBuckets(
  instructorName: string,
  buckets: TeacherAssignmentBucketItem[],
  centerCode: string = "205ALHP"
): string {
  const cleanName = instructorName.trim() || "Thầy/Cô";
  const actionLines: string[] = [];

  for (const bucket of buckets) {
    const cls = bucket.cls;
    const items = formatBucketActionItems(bucket);
    if (items.length === 0) continue;
    const sn =
      cls.weeklyOps.evaluatedSessionNumber || cls.currentSessionNumber;
    const sessionTag =
      sn > 0
        ? bucket.isSubstituteSessionOnly
          ? ` [Dạy thay Buổi ${sn}]`
          : ` (Buổi ${sn})`
        : "";
    actionLines.push(`• ${cls.classCode}${sessionTag}: ${items.join("; ")}.`);
  }

  if (actionLines.length === 0) {
    return `✅ [${centerCode}] Thầy/Cô ${cleanName} đã hoàn thành đầy đủ các đầu việc vận hành tuần hiện tại.`;
  }

  return [
    `📢 [NHẮC VIỆC VẬN HÀNH — CƠ SỞ ${centerCode}]`,
    `Gửi thầy/cô ${cleanName}, cơ sở nhờ thầy/cô rà soát và bổ sung các hạng mục còn thiếu dưới đây:`,
    ...actionLines,
    `👉 Cập nhật trên LMS: https://lms.mindx.edu.vn/admin/classes`,
    `👉 Cập nhật trên Teaching: https://teachingmindx.top/`,
    `Cảm ơn thầy/cô nhiều ạ!`,
  ].join("\n");
}

export function buildTeacherZaloReminder(
  instructorName: string,
  classes: AdminClassRowDto[],
  centerCode: string = "205ALHP"
): string {
  return buildTeacherZaloReminderFromBuckets(
    instructorName,
    classes.map((cls) => ({ cls, includeWeekly: true, includeOwner: true })),
    centerCode
  );
}

export function buildInstructorSummariesAndCampusText(
  classes: AdminClassRowDto[],
  centerCode: string = "205ALHP"
): {
  instructors: AdminInstructorSummaryDto[];
  campusZaloSummaryText: string;
} {
  const byTeacher = new Map<string, TeacherAssignmentBucketItem[]>();
  const teacherKeyByNorm = new Map<string, string>();
  const resolveTeacherBucketKey = (rawName: string): string => {
    const clean = rawName.trim() || "Chưa phân công GV";
    const norm = normalizeVietnameseName(clean);
    if (norm && teacherKeyByNorm.has(norm)) {
      return teacherKeyByNorm.get(norm)!;
    }
    if (norm) teacherKeyByNorm.set(norm, clean);
    return clean;
  };
  const pushBucket = (teacherKey: string, item: TeacherAssignmentBucketItem) => {
    const list = byTeacher.get(teacherKey) || [];
    list.push(item);
    byTeacher.set(teacherKey, list);
  };

  for (const cls of classes) {
    const ownerName = cls.mainTeacher.trim() || "Chưa phân công GV";
    const ownerKey = resolveTeacherBucketKey(ownerName);
    const sessionTeacherRaw = String(
      cls.weeklyOps?.evaluatedSessionTeacher || ""
    ).trim();
    const isDiffSessionTeacher =
      Boolean(cls.weeklyOps?.isSessionTeacherDifferent) &&
      Boolean(sessionTeacherRaw) &&
      normalizeVietnameseName(sessionTeacherRaw) !==
        normalizeVietnameseName(ownerName);

    if (isDiffSessionTeacher) {
      pushBucket(ownerKey, {
        cls,
        includeWeekly: false,
        includeOwner: true,
      });
      const weeklyItems = formatWeeklySessionMissingItems(cls);
      if (weeklyItems.length > 0) {
        const subTeacherKey = resolveTeacherBucketKey(sessionTeacherRaw);
        pushBucket(subTeacherKey, {
          cls,
          includeWeekly: true,
          includeOwner: false,
          isSubstituteSessionOnly: true,
        });
      }
    } else {
      pushBucket(ownerKey, {
        cls,
        includeWeekly: true,
        includeOwner: true,
      });
    }
  }

  const instructors: AdminInstructorSummaryDto[] = [];
  for (const [instructorName, teacherBuckets] of byTeacher.entries()) {
    let missingWeeklyOpsClasses = 0;
    let ungradedBtvnTotal = 0;
    let missingSpckCommentsTotal = 0;
    let missingSpckTasksClasses = 0;
    let makeupDebtCount = 0;

    for (const bucket of teacherBuckets) {
      const cls = bucket.cls;
      if (bucket.includeWeekly) {
        const hasWeeklyIssue =
          cls.weeklyOps.attendanceStatus === "NOT_MARKED" ||
          cls.weeklyOps.attendanceStatus === "PARTIAL" ||
          (cls.weeklyOps.evaluatedSessionNumber > 0 &&
            !cls.weeklyOps.hasSummaryAndHomework) ||
          cls.weeklyOps.missingCommentStudentNames.length > 0 ||
          cls.weeklyOps.isZaloLateOrMissing ||
          cls.weeklyOps.isLmsLateOrMissing ||
          Boolean(
            cls.weeklyOps.checkpointAlert &&
              !cls.weeklyOps.checkpointAlert.isMakeupPendingOnly &&
              cls.weeklyOps.checkpointAlert.missingScoreCount > 0
          );
        if (hasWeeklyIssue) missingWeeklyOpsClasses++;
      }

      if (bucket.includeOwner) {
        if (cls.blockType === "CODING") {
          ungradedBtvnTotal += Number(cls.btvnSummary.ungradedCellsCount || 0);
        }
        if (!cls.spckAudit.dataUnavailable) {
          missingSpckCommentsTotal += Number(
            cls.spckAudit.totalMissingTeacherComments || 0
          );
        }
        if (
          cls.spckTasks.eligibleGt9 &&
          cls.spckTasks.taskStatus !== "READY" &&
          cls.spckTasks.taskStatus !== "NOT_ELIGIBLE"
        ) {
          missingSpckTasksClasses++;
        }
        makeupDebtCount += cls.earlyWarnings.filter(
          (w) => w.type === "MAKEUP_DEBT"
        ).length;
      }
    }

    const ownedCount = teacherBuckets.filter((b) => b.includeOwner).length;
    instructors.push({
      instructorName,
      totalClasses: ownedCount > 0 ? ownedCount : teacherBuckets.length,
      missingWeeklyOpsClasses,
      ungradedBtvnTotal,
      missingSpckCommentsTotal,
      missingSpckTasksClasses,
      makeupDebtCount,
      zaloReminderText: buildTeacherZaloReminderFromBuckets(
        instructorName,
        teacherBuckets,
        centerCode
      ),
      classCodes: Array.from(
        new Set(teacherBuckets.map((b) => b.cls.classCode))
      ),
    });
  }

  instructors.sort((a, b) => {
    const scoreA =
      a.missingWeeklyOpsClasses * 10 +
      a.ungradedBtvnTotal +
      a.missingSpckCommentsTotal * 3 +
      a.missingSpckTasksClasses * 5;
    const scoreB =
      b.missingWeeklyOpsClasses * 10 +
      b.ungradedBtvnTotal +
      b.missingSpckCommentsTotal * 3 +
      b.missingSpckTasksClasses * 5;
    if (scoreB !== scoreA) return scoreB - scoreA;
    return a.instructorName.localeCompare(b.instructorName, "vi");
  });

  const actionSections = instructors
    .map((inst) => {
      const bucketsForTeacher = byTeacher.get(inst.instructorName) || [];
      const lines = bucketsForTeacher
        .map((bucket) => {
          const items = formatBucketActionItems(bucket);
          if (items.length === 0) return "";
          const sn =
            bucket.cls.weeklyOps.evaluatedSessionNumber ||
            bucket.cls.currentSessionNumber;
          const prefix = bucket.isSubstituteSessionOnly
            ? `${bucket.cls.classCode} [Dạy thay Buổi ${sn}]`
            : bucket.cls.classCode;
          return `  - ${prefix}: ${items.join("; ")}`;
        })
        .filter(Boolean);
      if (lines.length === 0) return "";
      return `👨‍🏫 ${inst.instructorName}:\n${lines.join("\n")}`;
    })
    .filter(Boolean);

  const campusZaloSummaryText =
    actionSections.length > 0
      ? [
          `📋 [TỔNG HỢP NHẮC VIỆC VẬN HÀNH TOÀN CƠ SỞ ${centerCode}]`,
          ...actionSections,
          `👉 LMS: https://lms.mindx.edu.vn/admin/classes | Teaching: https://teachingmindx.top/`,
        ].join("\n\n")
      : `✅ [CƠ SỞ ${centerCode}] Toàn bộ các lớp đều đã hoàn thành tốt đầu việc vận hành tuần hiện tại!`;

  return { instructors, campusZaloSummaryText };
}
