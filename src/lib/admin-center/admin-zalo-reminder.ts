import type {
  AdminTeacherDirectoryRecord,
  AdminTeacherIdentityLinkRecord,
} from "../db/sqlite";
import { normalizeVietnameseNamePreserveTones } from "../utils/vietnamese-match";
import {
  buildTeacherStableKey,
  isTeacherPlaceholderName,
  resolveTeacherIdentity3Tier,
} from "./admin-teacher-identity";
import type {
  AdminClassRowDto,
  AdminInstructorSummaryDto,
  AdminSnapshotIssueItem,
  AdminTeacherPresenceState,
} from "./admin-types";

function isClassBcnbVerified(cls: AdminClassRowDto): boolean {
  if (cls.weeklyOps?.bcnbWeekVerified === false) return false;
  if (cls.bcnbWeekVerified === false) return false;
  return true;
}

function isZaloOverdueForClass(cls: AdminClassRowDto): boolean {
  if (!isClassBcnbVerified(cls)) return false;
  const st = cls.weeklyOps?.zaloChannelState;
  if (st) return st === "OVERDUE";
  return Boolean(cls.weeklyOps?.isZaloLateOrMissing);
}

function isLmsOverdueForClass(cls: AdminClassRowDto): boolean {
  if (!isClassBcnbVerified(cls)) return false;
  const st = cls.weeklyOps?.lmsChannelState;
  if (st) return st === "OVERDUE";
  return Boolean(cls.weeklyOps?.isLmsLateOrMissing);
}

function hasActionableCheckpointAlert(cls: AdminClassRowDto): boolean {
  return Boolean(
    cls.weeklyOps?.checkpointAlert &&
      !cls.weeklyOps.checkpointAlert.isMakeupPendingOnly &&
      Number(cls.weeklyOps.checkpointAlert.missingScoreCount || 0) > 0
  );
}

function isBtvnOutOfSyncForClass(cls: AdminClassRowDto): boolean {
  if (cls.blockType !== "CODING" || !cls.btvnSummary?.applicable) return false;
  if (cls.btvnSummary.syncSeverity) {
    return cls.btvnSummary.syncSeverity === "OUT_OF_SYNC";
  }
  return Boolean(cls.btvnSummary.isOutOfSyncWithTeaching);
}

function formatWeeklySessionNonCheckpointItems(cls: AdminClassRowDto): string[] {
  const items: string[] = [];
  const sn = cls.weeklyOps.evaluatedSessionNumber || cls.currentSessionNumber;

  if (cls.weeklyOps.attendanceStatus === "NOT_MARKED") {
    items.push(`Chưa điểm danh Buổi ${sn}`);
  } else if (cls.weeklyOps.attendanceStatus === "PARTIAL") {
    items.push(`Còn ${cls.weeklyOps.unmarkedCount} HV chưa điểm danh Buổi ${sn}`);
  }

  if (
    cls.weeklyOps.evaluatedSessionNumber > 0 &&
    !cls.weeklyOps.hasSummaryAndHomework
  ) {
    items.push(`Thiếu tổng kết buổi ${sn}`);
  }

  if (cls.weeklyOps.missingCommentStudentNames.length > 0) {
    items.push(
      `Thiếu nhận xét LMS ${cls.weeklyOps.missingCommentStudentNames.length} HV đi học Buổi ${sn}`
    );
  }

  if (isZaloOverdueForClass(cls)) {
    items.push(
      `NX Zalo (Teaching): ${cls.weeklyOps.zaloStatus || "Quá hạn chưa ghi nhận"}`
    );
  }
  if (isLmsOverdueForClass(cls)) {
    items.push(
      `NX LMS (Teaching): ${cls.weeklyOps.lmsCheckStatus || "Quá hạn chưa ghi nhận"}`
    );
  }

  return items;
}

function formatCheckpointMissingItems(cls: AdminClassRowDto): string[] {
  if (!hasActionableCheckpointAlert(cls)) return [];
  const cp = cls.weeklyOps.checkpointAlert!;
  const safeSanitized = String(cp.sanitizedMessage || "").trim();
  if (safeSanitized) return [safeSanitized];
  const sn = Number(cp.sessionNumber || 0);
  const milestone = String(cp.milestone || "CHECKPOINT").trim();
  const count = Number(cp.missingScoreCount || 0);
  const missingLabel =
    milestone === "CP1"
      ? "thiếu điểm Check-point 1"
      : milestone === "CP2"
      ? "thiếu điểm Check-point 2"
      : milestone === "DEMO"
      ? "chưa có điểm sản phẩm cuối khóa"
      : "thiếu điểm đánh giá";
  const prefix = sn > 0 ? `Buổi ${sn} (${milestone})` : `(${milestone})`;
  return [`${prefix}: còn ${count} HV ${missingLabel}`];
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
    if (isBtvnOutOfSyncForClass(cls)) {
      items.push(`Điểm BTVN chưa khớp với Teaching`);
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

interface TeacherAssignmentBucketItem {
  cls: AdminClassRowDto;
  includeWeekly: boolean;
  includeOwner: boolean;
  includeCheckpoint: boolean;
  isSubstituteSessionOnly?: boolean;
  isCheckpointOriginOnly?: boolean;
  checkpointSessionNumber?: number;
  presenceState?: AdminTeacherPresenceState;
}

interface TeacherBucketAccumulator {
  bucketKey: string;
  displayName: string;
  lmsTeacherId: string | null;
  username: string;
  exactNameTones: string;
  teachingUsername: string;
  multiTeacherCandidates: string[];
  presenceStates: Set<AdminTeacherPresenceState>;
  sourceConflicts: Set<string>;
  items: TeacherAssignmentBucketItem[];
}

function formatBucketActionItems(bucket: TeacherAssignmentBucketItem): string[] {
  const weekly = bucket.includeWeekly
    ? formatWeeklySessionNonCheckpointItems(bucket.cls)
    : [];
  const cp = bucket.includeCheckpoint
    ? formatCheckpointMissingItems(bucket.cls)
    : [];
  const owner = bucket.includeOwner
    ? formatClassOwnerMissingItems(bucket.cls)
    : [];
  return [...weekly, ...cp, ...owner];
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
    const cpSn =
      bucket.checkpointSessionNumber ||
      cls.weeklyOps.checkpointAlert?.sessionNumber ||
      sn;
    const sessionTag = bucket.isCheckpointOriginOnly
      ? ` [Checkpoint Buổi ${cpSn}]`
      : sn > 0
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
    classes.map((cls) => ({
      cls,
      includeWeekly: true,
      includeOwner: true,
      includeCheckpoint: true,
    })),
    centerCode
  );
}

export interface BuildInstructorSummariesOptions {
  identityContext?: {
    directory: AdminTeacherDirectoryRecord[];
    directoryComplete: boolean;
    identityLinks: AdminTeacherIdentityLinkRecord[];
    classSourceConflictsByCode?: Map<string, string[]>;
    snapshotItems?: AdminSnapshotIssueItem[];
  };
}

function pickStrictestPresenceState(
  states: Set<AdminTeacherPresenceState>
): AdminTeacherPresenceState | undefined {
  if (states.has("MULTI_TEACHER")) return "MULTI_TEACHER";
  if (states.has("ABSENT")) return "ABSENT";
  if (states.has("MISSING_STATUS")) return "MISSING_STATUS";
  if (states.has("PRESENT")) return "PRESENT";
  return undefined;
}

export function buildInstructorSummariesAndCampusText(
  classes: AdminClassRowDto[],
  centerCode: string = "205ALHP",
  options?: BuildInstructorSummariesOptions
): {
  instructors: AdminInstructorSummaryDto[];
  campusZaloSummaryText: string;
} {
  const bucketsByKey = new Map<string, TeacherBucketAccumulator>();
  const keyById = new Map<string, string>();
  const keyByUsername = new Map<string, string>();
  const keyByNameTones = new Map<string, string>();

  const resolveOrCreateBucket = (ref: {
    name?: string | null;
    id?: string | null;
    username?: string | null;
    teachingUsername?: string | null;
    presence?: AdminTeacherPresenceState;
    candidates?: string[];
    sourceConflicts?: string[];
  }): TeacherBucketAccumulator => {
    const cleanId = String(ref.id || "").trim();
    const cleanUsername = String(ref.username || "")
      .trim()
      .toLowerCase();
    const cleanTeachingUsername = String(ref.teachingUsername || "")
      .trim()
      .toLowerCase();
    const rawName = String(ref.name || "").normalize("NFC").trim();
    const isMulti = ref.presence === "MULTI_TEACHER";
    const candidates = Array.isArray(ref.candidates)
      ? Array.from(new Set(ref.candidates.map((s) => String(s || "").trim()).filter(Boolean)))
      : [];
    const cleanName = isMulti
      ? rawName || candidates.join(" / ") || "Nhiều GV (cần đối chiếu)"
      : isTeacherPlaceholderName(rawName)
      ? "Chưa phân công GV"
      : rawName;
    const normTones = isTeacherPlaceholderName(cleanName)
      ? ""
      : normalizeVietnameseNamePreserveTones(cleanName);

    if (isMulti) {
      const multiKey = buildTeacherStableKey({
        displayName: cleanName,
        exactNameTones: normTones,
        multiTeacherCandidates: candidates.length >= 2 ? candidates : [cleanName, "multi"],
      });
      let acc = bucketsByKey.get(multiKey);
      if (!acc) {
        acc = {
          bucketKey: multiKey,
          displayName: cleanName,
          lmsTeacherId: null,
          username: "",
          exactNameTones: normTones,
          teachingUsername: "",
          multiTeacherCandidates: candidates,
          presenceStates: new Set<AdminTeacherPresenceState>(["MULTI_TEACHER"]),
          sourceConflicts: new Set<string>(ref.sourceConflicts || []),
          items: [],
        };
        bucketsByKey.set(multiKey, acc);
      } else {
        acc.presenceStates.add("MULTI_TEACHER");
        for (const c of candidates) {
          if (!acc.multiTeacherCandidates.includes(c)) {
            acc.multiTeacherCandidates.push(c);
          }
        }
        for (const sc of ref.sourceConflicts || []) acc.sourceConflicts.add(sc);
      }
      return acc;
    }

    let matchedKey: string | undefined;
    if (cleanId && keyById.has(cleanId)) {
      matchedKey = keyById.get(cleanId);
    }
    if (!matchedKey && cleanUsername && keyByUsername.has(cleanUsername)) {
      const candidateKey = keyByUsername.get(cleanUsername)!;
      const existing = bucketsByKey.get(candidateKey);
      if (existing && (!cleanId || !existing.lmsTeacherId || existing.lmsTeacherId === cleanId)) {
        matchedKey = candidateKey;
      }
    }
    if (!matchedKey && normTones && keyByNameTones.has(normTones)) {
      const candidateKey = keyByNameTones.get(normTones)!;
      const existing = bucketsByKey.get(candidateKey);
      const idConflict =
        Boolean(cleanId) &&
        Boolean(existing?.lmsTeacherId) &&
        existing!.lmsTeacherId !== cleanId;
      const usernameConflict =
        Boolean(cleanUsername) &&
        Boolean(existing?.username) &&
        existing!.username !== cleanUsername;
      if (existing && !idConflict && !usernameConflict) {
        matchedKey = candidateKey;
      }
    }

    if (!matchedKey) {
      const baseKey = buildTeacherStableKey({
        lmsTeacherId: cleanId || null,
        username: cleanUsername || null,
        displayName: cleanName,
        exactNameTones: normTones,
      });
      matchedKey = baseKey;
      // Avoid accidental key collision if same tone name exists with a DIFFERENT lmsTeacherId
      let suffix = 1;
      while (bucketsByKey.has(matchedKey)) {
        const existing = bucketsByKey.get(matchedKey)!;
        const sameBucket =
          (cleanId && existing.lmsTeacherId === cleanId) ||
          (!cleanId && !existing.lmsTeacherId && existing.exactNameTones === normTones);
        if (sameBucket) break;
        matchedKey = `${baseKey}#${++suffix}`;
      }
    }

    let acc = bucketsByKey.get(matchedKey);
    if (!acc) {
      acc = {
        bucketKey: matchedKey,
        displayName: cleanName,
        lmsTeacherId: cleanId || null,
        username: cleanUsername,
        exactNameTones: normTones,
        teachingUsername: cleanTeachingUsername,
        multiTeacherCandidates: [],
        presenceStates: new Set<AdminTeacherPresenceState>(),
        sourceConflicts: new Set<string>(),
        items: [],
      };
      bucketsByKey.set(matchedKey, acc);
    } else {
      if (!acc.lmsTeacherId && cleanId) acc.lmsTeacherId = cleanId;
      if (!acc.username && cleanUsername) acc.username = cleanUsername;
      if (!acc.teachingUsername && cleanTeachingUsername) {
        acc.teachingUsername = cleanTeachingUsername;
      }
      if (
        acc.displayName === "Chưa phân công GV" &&
        cleanName !== "Chưa phân công GV"
      ) {
        acc.displayName = cleanName;
      }
      if (!acc.exactNameTones && normTones) acc.exactNameTones = normTones;
    }

    if (ref.presence) acc.presenceStates.add(ref.presence);
    for (const sc of ref.sourceConflicts || []) {
      if (sc) acc.sourceConflicts.add(sc);
    }
    if (cleanId && !keyById.has(cleanId)) keyById.set(cleanId, matchedKey);
    if (cleanUsername && !keyByUsername.has(cleanUsername)) {
      keyByUsername.set(cleanUsername, matchedKey);
    }
    if (normTones && !keyByNameTones.has(normTones)) {
      keyByNameTones.set(normTones, matchedKey);
    }

    return acc;
  };

  const conflictsByClassCode = options?.identityContext?.classSourceConflictsByCode;

  for (const cls of classes) {
    const classConflicts = conflictsByClassCode?.get(cls.classCode) || [];
    const ownerAcc = resolveOrCreateBucket({
      name: cls.mainTeacher,
      id: cls.mainTeacherId,
      username: cls.mainTeacherUsername,
      teachingUsername: cls.teachingInstructorUsername,
      sourceConflicts: classConflicts,
    });

    const evalTeacherRaw = String(cls.weeklyOps?.evaluatedSessionTeacher || "").trim();
    const evalPresence = cls.weeklyOps?.evaluatedSessionTeacherPresence;
    const evalHasClue =
      Boolean(String(cls.weeklyOps?.evaluatedSessionTeacherId || "").trim()) ||
      Boolean(String(cls.weeklyOps?.evaluatedSessionTeacherUsername || "").trim()) ||
      !isTeacherPlaceholderName(evalTeacherRaw) ||
      evalPresence === "MULTI_TEACHER";

    const isEvalDifferent = (() => {
      if (evalPresence === "MULTI_TEACHER") return true;
      if (!evalHasClue) return false;
      const evalId = String(cls.weeklyOps?.evaluatedSessionTeacherId || "").trim();
      const ownerId = String(cls.mainTeacherId || "").trim();
      if (evalId && ownerId) return evalId !== ownerId;
      const evalUser = String(cls.weeklyOps?.evaluatedSessionTeacherUsername || "")
        .trim()
        .toLowerCase();
      const ownerUser = String(cls.mainTeacherUsername || "")
        .trim()
        .toLowerCase();
      if (evalUser && ownerUser) return evalUser !== ownerUser;
      const evalNorm = normalizeVietnameseNamePreserveTones(evalTeacherRaw);
      const ownerNorm = normalizeVietnameseNamePreserveTones(cls.mainTeacher || "");
      if (evalNorm && ownerNorm) return evalNorm !== ownerNorm;
      return Boolean(cls.weeklyOps?.isSessionTeacherDifferent);
    })();

    const evalAcc = isEvalDifferent
      ? resolveOrCreateBucket({
          name: evalTeacherRaw,
          id: cls.weeklyOps?.evaluatedSessionTeacherId,
          username: cls.weeklyOps?.evaluatedSessionTeacherUsername,
          presence: evalPresence,
          candidates: cls.weeklyOps?.evaluatedSessionTeacherCandidates,
        })
      : ownerAcc;

    // If same teacher taught evaluated session, record its attendance presence state on ownerAcc
    if (!isEvalDifferent && evalPresence) {
      ownerAcc.presenceStates.add(evalPresence);
    }

    // B5: Resolve Checkpoint's OWN origin responsible teacher!
    // NEVER route Session 5 Checkpoint alert into Session 6 substitute teacher's bucket!
    const cp = cls.weeklyOps?.checkpointAlert;
    const hasCp = hasActionableCheckpointAlert(cls);
    let cpAcc: TeacherBucketAccumulator | null = null;
    if (hasCp && cp) {
      const cpPresence = cp.responsibleTeacherPresence;
      const cpHasExplicitTeacher =
        Boolean(String(cp.responsibleTeacherId || "").trim()) ||
        Boolean(String(cp.responsibleTeacherUsername || "").trim()) ||
        !isTeacherPlaceholderName(cp.responsibleTeacherName) ||
        cpPresence === "MULTI_TEACHER";

      if (cpHasExplicitTeacher) {
        const cpId = String(cp.responsibleTeacherId || "").trim();
        const ownerId = String(cls.mainTeacherId || "").trim();
        const cpUser = String(cp.responsibleTeacherUsername || "")
          .trim()
          .toLowerCase();
        const ownerUser = String(cls.mainTeacherUsername || "")
          .trim()
          .toLowerCase();
        const cpNorm = normalizeVietnameseNamePreserveTones(
          cp.responsibleTeacherName || ""
        );
        const ownerNorm = normalizeVietnameseNamePreserveTones(cls.mainTeacher || "");
        const cpSameAsOwner = (() => {
          if (cpPresence === "MULTI_TEACHER") return false;
          if (cpId && ownerId) return cpId === ownerId;
          if (cpUser && ownerUser) return cpUser === ownerUser;
          if (cpNorm && ownerNorm) return cpNorm === ownerNorm;
          return false;
        })();

        cpAcc = cpSameAsOwner
          ? ownerAcc
          : resolveOrCreateBucket({
              name: cp.responsibleTeacherName,
              id: cp.responsibleTeacherId,
              username: cp.responsibleTeacherUsername,
              presence: cpPresence,
              candidates: cp.responsibleTeacherCandidates,
            });
        if (cpSameAsOwner && cpPresence) {
          ownerAcc.presenceStates.add(cpPresence);
        }
      } else if (
        Number(cp.sessionNumber || 0) > 0 &&
        Number(cp.sessionNumber) === Number(cls.weeklyOps?.evaluatedSessionNumber || 0)
      ) {
        cpAcc = evalAcc;
      } else {
        cpAcc = ownerAcc;
      }
    }

    const cpBelongsToOwner = Boolean(hasCp && cpAcc && cpAcc.bucketKey === ownerAcc.bucketKey);
    const cpBelongsToEvalSub = Boolean(
      hasCp && isEvalDifferent && cpAcc && cpAcc.bucketKey === evalAcc.bucketKey
    );
    const cpBelongsToOtherOrigin = Boolean(
      hasCp &&
        cpAcc &&
        cpAcc.bucketKey !== ownerAcc.bucketKey &&
        (!isEvalDifferent || cpAcc.bucketKey !== evalAcc.bucketKey)
    );

    if (isEvalDifferent) {
      ownerAcc.items.push({
        cls,
        includeWeekly: false,
        includeOwner: true,
        includeCheckpoint: cpBelongsToOwner,
        ...(cpBelongsToOwner && cp ? { checkpointSessionNumber: cp.sessionNumber } : {}),
      });

      const weeklyNonCpItems = formatWeeklySessionNonCheckpointItems(cls);
      if (weeklyNonCpItems.length > 0 || cpBelongsToEvalSub) {
        evalAcc.items.push({
          cls,
          includeWeekly: weeklyNonCpItems.length > 0,
          includeOwner: false,
          includeCheckpoint: cpBelongsToEvalSub,
          isSubstituteSessionOnly: true,
          ...(cpBelongsToEvalSub && cp ? { checkpointSessionNumber: cp.sessionNumber } : {}),
          ...(evalPresence ? { presenceState: evalPresence } : {}),
        });
      }
    } else {
      ownerAcc.items.push({
        cls,
        includeWeekly: true,
        includeOwner: true,
        includeCheckpoint: cpBelongsToOwner,
        ...(cpBelongsToOwner && cp ? { checkpointSessionNumber: cp.sessionNumber } : {}),
        ...(evalPresence ? { presenceState: evalPresence } : {}),
      });
    }

    if (cpBelongsToOtherOrigin && cpAcc && cp) {
      cpAcc.items.push({
        cls,
        includeWeekly: false,
        includeOwner: false,
        includeCheckpoint: true,
        isCheckpointOriginOnly: true,
        checkpointSessionNumber: cp.sessionNumber,
        ...(cp.responsibleTeacherPresence
          ? { presenceState: cp.responsibleTeacherPresence }
          : {}),
      });
    }
  }

  const snapshotItemsByTeacherKey = new Map<string, AdminSnapshotIssueItem[]>();
  for (const item of options?.identityContext?.snapshotItems || []) {
    const key = String(item.responsibleTeacherKey || "").trim();
    if (!key) continue;
    const list = snapshotItemsByTeacherKey.get(key) || [];
    list.push(item);
    snapshotItemsByTeacherKey.set(key, list);
  }

  const instructors: AdminInstructorSummaryDto[] = [];
  const instructorBucketsList: TeacherAssignmentBucketItem[][] = [];

  for (const acc of bucketsByKey.values()) {
    const teacherBuckets = acc.items;
    let missingWeeklyOpsClasses = 0;
    let ungradedBtvnTotal = 0;
    let missingSpckCommentsTotal = 0;
    let missingSpckTasksClasses = 0;
    let makeupDebtCount = 0;
    let zaloOverdueClasses = 0;
    let lmsOverdueClasses = 0;
    let checkpointMissingTotal = 0;
    let btvnOutOfSyncClasses = 0;
    let totalOpenIssues = 0;

    for (const bucket of teacherBuckets) {
      const cls = bucket.cls;
      let bucketHasWeeklyOrCpIssue = false;

      if (bucket.includeWeekly) {
        const zaloOverdue = isZaloOverdueForClass(cls);
        const lmsOverdue = isLmsOverdueForClass(cls);
        if (zaloOverdue) {
          zaloOverdueClasses++;
          totalOpenIssues++;
        }
        if (lmsOverdue) {
          lmsOverdueClasses++;
          totalOpenIssues++;
        }
        const attMissing =
          cls.weeklyOps.attendanceStatus === "NOT_MARKED" ||
          cls.weeklyOps.attendanceStatus === "PARTIAL";
        const sumMissing =
          cls.weeklyOps.evaluatedSessionNumber > 0 &&
          !cls.weeklyOps.hasSummaryAndHomework;
        const commentMissing = cls.weeklyOps.missingCommentStudentNames.length > 0;
        if (attMissing) totalOpenIssues++;
        if (sumMissing) totalOpenIssues++;
        if (commentMissing) totalOpenIssues++;

        if (attMissing || sumMissing || commentMissing || zaloOverdue || lmsOverdue) {
          bucketHasWeeklyOrCpIssue = true;
        }
      }

      if (bucket.includeCheckpoint && hasActionableCheckpointAlert(cls)) {
        bucketHasWeeklyOrCpIssue = true;
        checkpointMissingTotal += Number(
          cls.weeklyOps.checkpointAlert?.missingScoreCount || 0
        );
        totalOpenIssues++;
      }

      if (bucketHasWeeklyOrCpIssue) {
        missingWeeklyOpsClasses++;
      }

      if (bucket.includeOwner) {
        if (cls.blockType === "CODING") {
          const ungraded = Number(cls.btvnSummary.ungradedCellsCount || 0);
          ungradedBtvnTotal += ungraded;
          if (ungraded > 0) totalOpenIssues++;
          if (isBtvnOutOfSyncForClass(cls)) {
            btvnOutOfSyncClasses++;
            totalOpenIssues++;
          }
        }
        if (!cls.spckAudit.dataUnavailable) {
          const missingComments = Number(
            cls.spckAudit.totalMissingTeacherComments || 0
          );
          missingSpckCommentsTotal += missingComments;
          if (Number(cls.spckAudit.totalMissingUploads || 0) > 0) totalOpenIssues++;
          if (missingComments > 0) totalOpenIssues++;
        }
        if (
          cls.spckTasks.eligibleGt9 &&
          cls.spckTasks.taskStatus !== "READY" &&
          cls.spckTasks.taskStatus !== "NOT_ELIGIBLE"
        ) {
          missingSpckTasksClasses++;
          totalOpenIssues++;
        }
        const makeupCnt = cls.earlyWarnings.filter(
          (w) => w.type === "MAKEUP_DEBT"
        ).length;
        makeupDebtCount += makeupCnt;
        if (makeupCnt > 0) totalOpenIssues++;
      }
    }

    const identityCtx = options?.identityContext;
    const strictestPresence = pickStrictestPresenceState(acc.presenceStates);
    const resolvedIdentity = identityCtx
      ? resolveTeacherIdentity3Tier({
          centerCode,
          lmsTeacherId: acc.lmsTeacherId,
          username: acc.username || undefined,
          displayName: acc.displayName,
          teachingUsername: acc.teachingUsername || undefined,
          sourceConflicts: Array.from(acc.sourceConflicts),
          presenceState: strictestPresence,
          multiTeacherCandidates: acc.multiTeacherCandidates,
          directory: identityCtx.directory,
          directoryComplete: identityCtx.directoryComplete,
          identityLinks: identityCtx.identityLinks,
        })
      : null;

    const effectiveTeacherKey = resolvedIdentity?.teacherKey || acc.bucketKey;
    const ownedCount = teacherBuckets.filter((b) => b.includeOwner).length;
    const instructorName = acc.displayName;
    const matchedSnapshotItems = snapshotItemsByTeacherKey.get(effectiveTeacherKey);

    const summaryDto: AdminInstructorSummaryDto = {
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
      classCodes: Array.from(new Set(teacherBuckets.map((b) => b.cls.classCode))),
      teacherKey: effectiveTeacherKey,
      lmsTeacherId: resolvedIdentity
        ? resolvedIdentity.lmsTeacherId
        : acc.lmsTeacherId,
      ...(resolvedIdentity?.username || acc.username
        ? { username: resolvedIdentity?.username || acc.username }
        : {}),
      exactNameTones:
        resolvedIdentity?.pendingConfirmLinkName ||
        resolvedIdentity?.exactNameTones ||
        acc.exactNameTones,
      ...(resolvedIdentity
        ? {
            identityStatus: resolvedIdentity.status,
            identityConflictReason: resolvedIdentity.conflictReason ?? null,
            ...(resolvedIdentity.candidateTeacherIds &&
            resolvedIdentity.candidateTeacherIds.length > 0
              ? { candidateTeacherIds: resolvedIdentity.candidateTeacherIds }
              : resolvedIdentity.candidateTeacherId
              ? { candidateTeacherIds: [resolvedIdentity.candidateTeacherId] }
              : {}),
            hasVerifiedWorkEmail: resolvedIdentity.hasVerifiedWorkEmail,
            ...(resolvedIdentity.workEmailMasked
              ? { workEmailMasked: resolvedIdentity.workEmailMasked }
              : {}),
            canSendEmail: resolvedIdentity.canSendEmail,
            emailBlockedReason: resolvedIdentity.emailBlockedReason ?? null,
          }
        : {}),
      zaloOverdueClasses,
      lmsOverdueClasses,
      checkpointMissingTotal,
      btvnOutOfSyncClasses,
      totalOpenIssues:
        matchedSnapshotItems && matchedSnapshotItems.length > 0
          ? matchedSnapshotItems.length
          : totalOpenIssues,
      ...(matchedSnapshotItems && matchedSnapshotItems.length > 0
        ? { issueItems: matchedSnapshotItems }
        : {}),
    };

    instructors.push(summaryDto);
    instructorBucketsList.push(teacherBuckets);
  }

  const paired = instructors.map((inst, idx) => ({
    inst,
    buckets: instructorBucketsList[idx],
  }));

  paired.sort((a, b) => {
    const scoreA =
      a.inst.missingWeeklyOpsClasses * 10 +
      a.inst.ungradedBtvnTotal +
      a.inst.missingSpckCommentsTotal * 3 +
      a.inst.missingSpckTasksClasses * 5;
    const scoreB =
      b.inst.missingWeeklyOpsClasses * 10 +
      b.inst.ungradedBtvnTotal +
      b.inst.missingSpckCommentsTotal * 3 +
      b.inst.missingSpckTasksClasses * 5;
    if (scoreB !== scoreA) return scoreB - scoreA;
    return a.inst.instructorName.localeCompare(b.inst.instructorName, "vi");
  });

  const sortedInstructors = paired.map((p) => p.inst);

  const actionSections = paired
    .map(({ inst, buckets: bucketsForTeacher }) => {
      const lines = bucketsForTeacher
        .map((bucket) => {
          const items = formatBucketActionItems(bucket);
          if (items.length === 0) return "";
          const sn =
            bucket.cls.weeklyOps.evaluatedSessionNumber ||
            bucket.cls.currentSessionNumber;
          const cpSn =
            bucket.checkpointSessionNumber ||
            bucket.cls.weeklyOps.checkpointAlert?.sessionNumber ||
            sn;
          const prefix = bucket.isCheckpointOriginOnly
            ? `${bucket.cls.classCode} [Checkpoint Buổi ${cpSn}]`
            : bucket.isSubstituteSessionOnly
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

  return { instructors: sortedInstructors, campusZaloSummaryText };
}
