import type {
  AdminTeacherDirectoryRecord,
  AdminTeacherIdentityLinkRecord,
} from "../db/sqlite";
import { normalizeVietnameseNamePreserveTones } from "../utils/vietnamese-match";
import type {
  AdminTeacherIdentityResolution,
  AdminTeacherIdentityStatus,
  AdminTeacherPresenceState,
} from "./admin-types";

export const ADMIN_REPORT_RULE_VERSION = "v2.2-2026-12";

const TA_ROLE_WORD_BOUNDARY_REGEX =
  /\bta\b|teaching\s*assistant|trợ\s*giảng|\bassistant\b|\bmentor\b|\btutor\b/i;

const STRICT_WORK_EMAIL_REGEX =
  /^[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}$/;

const UNASSIGNED_NAME_PLACEHOLDERS = new Set([
  "",
  "-",
  "--",
  "n/a",
  "none",
  "null",
  "chưa phân công",
  "chưa phân công gv",
  "chưa có gv",
  "chưa rõ",
  "unknown",
]);

/**
 * Strictly detects Teaching Assistant / Mentor / Tutor role names using word boundaries
 * so values like "Teaching Staff" ("s-ta-ff") are NEVER misclassified as TA (B3 fix).
 */
export function isTaRoleNameStrict(roleName: string): boolean {
  const normalized = String(roleName || "")
    .normalize("NFC")
    .trim()
    .toLowerCase();
  if (!normalized) return false;
  return TA_ROLE_WORD_BOUNDARY_REGEX.test(normalized);
}

/**
 * Validates and normalizes a work email address. Returns "" if invalid or unsafe.
 */
export function sanitizeWorkEmailStrict(rawEmail: unknown): string {
  const clean = String(rawEmail || "")
    .trim()
    .toLowerCase();
  if (!clean || clean.length > 254 || /[\r\n\s]/.test(clean)) return "";
  return STRICT_WORK_EMAIL_REGEX.test(clean) ? clean : "";
}

/**
 * Produces a safe masked display string for overview tables (e.g. "ng***@mindx.edu.vn").
 * Full work email is never exposed in logs or overview summaries.
 */
export function maskWorkEmail(email: string): string {
  const clean = sanitizeWorkEmailStrict(email);
  if (!clean) return "";
  const atIdx = clean.indexOf("@");
  if (atIdx <= 0) return "";
  const local = clean.slice(0, atIdx);
  const domain = clean.slice(atIdx + 1);
  if (!local || !domain) return "";

  if (local.length <= 1) return `*@${domain}`;
  if (local.length === 2) return `${local[0]}*@${domain}`;
  if (local.length === 3) return `${local[0]}***@${domain}`;
  return `${local.slice(0, 2)}***@${domain}`;
}

export function isTeacherPlaceholderName(rawName: unknown): boolean {
  const exact = normalizeVietnameseNamePreserveTones(String(rawName || ""));
  return UNASSIGNED_NAME_PLACEHOLDERS.has(exact);
}

/**
 * Builds a deterministic, tone-preserving stable teacher grouping key.
 * Priority: lmsTeacherId > lowercase username > tone-preserving exact name > "unassigned".
 */
export function buildTeacherStableKey(params: {
  lmsTeacherId?: string | null;
  username?: string | null;
  displayName?: string | null;
  exactNameTones?: string | null;
  multiTeacherCandidates?: string[] | null;
}): string {
  if (
    Array.isArray(params.multiTeacherCandidates) &&
    params.multiTeacherCandidates.length >= 2
  ) {
    const sorted = Array.from(
      new Set(
        params.multiTeacherCandidates
          .map((n) => normalizeVietnameseNamePreserveTones(n))
          .filter((n) => n && !UNASSIGNED_NAME_PLACEHOLDERS.has(n))
      )
    ).sort();
    if (sorted.length >= 2) {
      return `multi:${sorted.join("|")}`;
    }
  }

  const id = String(params.lmsTeacherId || "").trim();
  if (id) return `id:${id}`;

  const username = String(params.username || "")
    .trim()
    .toLowerCase();
  if (username) return `user:${username}`;

  const exactName = normalizeVietnameseNamePreserveTones(
    String(params.exactNameTones || params.displayName || "")
  );
  if (exactName && !UNASSIGNED_NAME_PLACEHOLDERS.has(exactName)) {
    return `name:${exactName}`;
  }

  return "unassigned";
}

export interface ResolveTeacherIdentity3TierInput {
  centerCode: string;
  lmsTeacherId?: string | null;
  username?: string | null;
  displayName?: string | null;
  /** Optional secondary-source clues for automatic LMS vs Teaching conflict detection. */
  teachingLmsTeacherId?: string | null;
  teachingUsername?: string | null;
  teachingDisplayName?: string | null;
  sourceConflicts?: string[];
  presenceState?: AdminTeacherPresenceState;
  isTaFlag?: boolean;
  multiTeacherCandidates?: string[];
  directory: AdminTeacherDirectoryRecord[];
  directoryComplete: boolean;
  identityLinks: AdminTeacherIdentityLinkRecord[];
}

export interface TeacherIdentity3TierResult
  extends AdminTeacherIdentityResolution {
  lmsTeacherId: string | null;
  canSendEmail: boolean;
  reviewReason: string | null;
  workEmailMasked: string;
  teacherKey: string;
  pendingConfirmLinkName: string | null;
  candidateTeacherId: string | null;
  matchedTier: 1 | 2 | 3 | null;
}

function dedupeStrings(items: string[]): string[] {
  return Array.from(
    new Set(items.map((s) => String(s || "").trim()).filter(Boolean))
  );
}

/**
 * Resolves a teacher's authoritative identity across 3 strict tiers (v2.2):
 *  - Multi-source conflict / MULTI_TEACHER / shared workEmail collision -> CONFLICT_REVIEW (canSendEmail=false)
 *  - Tier 1: exact lmsTeacherId against active directory -> VERIFIED_ID
 *  - Tier 2: unique lowercase username against active directory -> VERIFIED_USERNAME
 *  - Tier 3: unique tone-preserving full name (normalizeVietnameseNamePreserveTones)
 *      -> ACTIVE link in identityLinks -> VERIFIED_LINKED_NAME
 *      -> No active link -> NEEDS_FIRST_CONFIRM (canSendEmail=false)
 *
 * Email automation is strictly blocked (`canSendEmail=false`) when:
 *  - `directoryComplete === false`
 *  - `isTaFlag === true`
 *  - `presenceState` is `"ABSENT" | "MISSING_STATUS" | "MULTI_TEACHER"`
 *  - any conflict, shared workEmail collision, missing/invalid workEmail, or unconfirmed Tier-3 match.
 */
export function resolveTeacherIdentity3Tier(
  input: ResolveTeacherIdentity3TierInput
): TeacherIdentity3TierResult {
  const centerCode = String(input.centerCode || "")
    .trim()
    .toUpperCase();
  const directoryComplete = Boolean(input.directoryComplete);
  const isTaFlag = Boolean(input.isTaFlag);
  const presenceState = input.presenceState;

  const rawId = String(input.lmsTeacherId || "").trim();
  const rawUsername = String(input.username || "")
    .trim()
    .toLowerCase();
  const rawDisplayName = String(input.displayName || "")
    .normalize("NFC")
    .trim();
  const exactNameTones = normalizeVietnameseNamePreserveTones(rawDisplayName);
  const hasRealName = !isTeacherPlaceholderName(rawDisplayName);

  const teachingId = String(input.teachingLmsTeacherId || "").trim();
  const teachingUsername = String(input.teachingUsername || "")
    .trim()
    .toLowerCase();
  const teachingDisplayName = String(input.teachingDisplayName || "")
    .normalize("NFC")
    .trim();
  const teachingExactName =
    normalizeVietnameseNamePreserveTones(teachingDisplayName);
  const hasRealTeachingName = !isTeacherPlaceholderName(teachingDisplayName);

  const fallbackDisplayName = hasRealName
    ? rawDisplayName
    : hasRealTeachingName
    ? teachingDisplayName
    : rawDisplayName || "Chưa phân công GV";

  // 1. Index center directory (strictly scoped to exact non-empty centerCode)
  const centerDirectory = (Array.isArray(input.directory) ? input.directory : []).filter(
    (entry) => {
      if (!entry || typeof entry !== "object") return false;
      const entryCenter = String(entry.centerCode || "")
        .trim()
        .toUpperCase();
      return Boolean(centerCode) && Boolean(entryCenter) && entryCenter === centerCode;
    }
  );

  const allById = new Map<string, AdminTeacherDirectoryRecord>();
  const activeById = new Map<string, AdminTeacherDirectoryRecord>();
  const allByUsername = new Map<string, AdminTeacherDirectoryRecord[]>();
  const activeByUsername = new Map<string, AdminTeacherDirectoryRecord[]>();
  const allByExactName = new Map<string, AdminTeacherDirectoryRecord[]>();
  const activeByExactName = new Map<string, AdminTeacherDirectoryRecord[]>();
  const activeByWorkEmail = new Map<string, AdminTeacherDirectoryRecord[]>();

  for (const row of centerDirectory) {
    const tid = String(row.lmsTeacherId || "").trim();
    if (!tid) continue;
    allById.set(tid, row);

    const uname = String(row.username || "")
      .trim()
      .toLowerCase();
    const normName = normalizeVietnameseNamePreserveTones(
      row.fullNameNormalizedTones || row.fullName || ""
    );
    const cleanEmail = sanitizeWorkEmailStrict(row.workEmail);
    const isActive = row.isActive === 1;

    if (uname) {
      const list = allByUsername.get(uname) || [];
      list.push(row);
      allByUsername.set(uname, list);
    }
    if (normName) {
      const list = allByExactName.get(normName) || [];
      list.push(row);
      allByExactName.set(normName, list);
    }

    if (isActive) {
      activeById.set(tid, row);
      if (uname) {
        const list = activeByUsername.get(uname) || [];
        list.push(row);
        activeByUsername.set(uname, list);
      }
      if (normName) {
        const list = activeByExactName.get(normName) || [];
        list.push(row);
        activeByExactName.set(normName, list);
      }
      if (cleanEmail) {
        const list = activeByWorkEmail.get(cleanEmail) || [];
        list.push(row);
        activeByWorkEmail.set(cleanEmail, list);
      }
    }
  }

  // Index ACTIVE identity links for this center (tone-preserving exact name)
  const activeLinkByName = new Map<string, AdminTeacherIdentityLinkRecord>();
  for (const link of Array.isArray(input.identityLinks) ? input.identityLinks : []) {
    if (!link || typeof link !== "object") continue;
    if (link.status !== "ACTIVE") continue;
    const linkCenter = String(link.centerCode || "")
      .trim()
      .toUpperCase();
    if (!centerCode || !linkCenter || linkCenter !== centerCode) continue;
    const key = normalizeVietnameseNamePreserveTones(link.exactNameTones || "");
    if (!key) continue;
    activeLinkByName.set(key, link);
  }

  const makeBlockedResult = (opts: {
    status: AdminTeacherIdentityStatus;
    lmsTeacherId?: string | null;
    username?: string;
    displayName?: string;
    exactName?: string;
    workEmailMasked?: string;
    candidateTeacherIds?: string[];
    conflictReason?: string | null;
    emailBlockedReason: string;
    pendingConfirmLinkName?: string | null;
    candidateTeacherId?: string | null;
    matchedTier?: 1 | 2 | 3 | null;
  }): TeacherIdentity3TierResult => {
    const finalDisplay = opts.displayName || fallbackDisplayName;
    const finalExact =
      opts.exactName !== undefined
        ? opts.exactName
        : normalizeVietnameseNamePreserveTones(finalDisplay);
    const finalId = opts.lmsTeacherId ?? null;
    const finalUsername = opts.username || rawUsername || undefined;
    return {
      status: opts.status,
      lmsTeacherId: finalId,
      ...(finalUsername ? { username: finalUsername } : {}),
      displayName: finalDisplay,
      exactNameTones: finalExact,
      workEmail: undefined,
      hasVerifiedWorkEmail: false,
      canSendEmail: false,
      emailBlockedReason: opts.emailBlockedReason,
      reviewReason: opts.emailBlockedReason,
      conflictReason: opts.conflictReason ?? null,
      ...(opts.candidateTeacherIds && opts.candidateTeacherIds.length > 0
        ? { candidateTeacherIds: dedupeStrings(opts.candidateTeacherIds) }
        : {}),
      workEmailMasked: opts.workEmailMasked || "",
      teacherKey: buildTeacherStableKey({
        lmsTeacherId:
          opts.status === "VERIFIED_ID" ||
          opts.status === "VERIFIED_USERNAME" ||
          opts.status === "VERIFIED_LINKED_NAME"
            ? finalId
            : null,
        username:
          opts.status === "CONFLICT_REVIEW" ? undefined : finalUsername,
        displayName: finalDisplay,
        exactNameTones: finalExact,
        multiTeacherCandidates:
          presenceState === "MULTI_TEACHER"
            ? input.multiTeacherCandidates
            : undefined,
      }),
      pendingConfirmLinkName: opts.pendingConfirmLinkName ?? null,
      candidateTeacherId: opts.candidateTeacherId ?? null,
      matchedTier: opts.matchedTier ?? null,
    };
  };

  // Helper to finalize a uniquely matched active directory teacher (Tier 1 / 2 / 3-linked)
  const finalizeVerifiedMatch = (
    matched: AdminTeacherDirectoryRecord,
    status: "VERIFIED_ID" | "VERIFIED_USERNAME" | "VERIFIED_LINKED_NAME",
    tier: 1 | 2 | 3
  ): TeacherIdentity3TierResult => {
    const matchedEmail = sanitizeWorkEmailStrict(matched.workEmail);
    const matchedNormName = normalizeVietnameseNamePreserveTones(
      matched.fullNameNormalizedTones || matched.fullName || fallbackDisplayName
    );
    const matchedDisplay = matched.fullName || fallbackDisplayName;

    // Check shared workEmail collision across active teachers in directory
    if (matchedEmail) {
      const sameEmailTeachers = activeByWorkEmail.get(matchedEmail) || [];
      if (sameEmailTeachers.length >= 2) {
        return makeBlockedResult({
          status: "CONFLICT_REVIEW",
          lmsTeacherId: matched.lmsTeacherId,
          username: matched.username || undefined,
          displayName: matchedDisplay,
          exactName: matchedNormName,
          candidateTeacherIds: sameEmailTeachers.map((t) => t.lmsTeacherId),
          conflictReason: "SHARED_WORK_EMAIL_CONFLICT",
          emailBlockedReason: "SHARED_WORK_EMAIL_CONFLICT",
          matchedTier: tier,
        });
      }
    }

    const hasVerifiedWorkEmail = Boolean(matchedEmail && directoryComplete);
    let emailBlockedReason: string | null = null;
    if (!directoryComplete) {
      emailBlockedReason = "DIRECTORY_INCOMPLETE";
    } else if (isTaFlag) {
      emailBlockedReason = "TA_ROLE_NOT_ELIGIBLE_FOR_AUTO_EMAIL";
    } else if (presenceState === "ABSENT") {
      emailBlockedReason = "TEACHER_PRESENCE_ABSENT";
    } else if (presenceState === "MISSING_STATUS") {
      emailBlockedReason = "TEACHER_PRESENCE_MISSING_STATUS";
    } else if (presenceState === "MULTI_TEACHER") {
      emailBlockedReason = "MULTI_TEACHER_AMBIGUOUS";
    } else if (!matchedEmail) {
      emailBlockedReason = "MISSING_OR_INVALID_WORK_EMAIL";
    }

    const canSendEmail = hasVerifiedWorkEmail && emailBlockedReason === null;
    const masked = matchedEmail ? maskWorkEmail(matchedEmail) : "";

    return {
      status,
      lmsTeacherId: matched.lmsTeacherId,
      ...(matched.username ? { username: matched.username } : {}),
      displayName: matchedDisplay,
      exactNameTones: matchedNormName,
      workEmail: hasVerifiedWorkEmail ? matchedEmail : undefined,
      hasVerifiedWorkEmail,
      canSendEmail,
      emailBlockedReason,
      reviewReason: emailBlockedReason,
      conflictReason: null,
      workEmailMasked: masked,
      teacherKey: buildTeacherStableKey({
        lmsTeacherId: matched.lmsTeacherId,
        username: matched.username,
        displayName: matchedDisplay,
        exactNameTones: matchedNormName,
      }),
      pendingConfirmLinkName: null,
      candidateTeacherId: matched.lmsTeacherId,
      matchedTier: tier,
    };
  };

  // 2. Multi-source conflict check FIRST (explicit sourceConflicts or LMS vs Teaching disagreement)
  const detectedSourceConflicts = dedupeStrings(input.sourceConflicts || []);
  if (rawId && teachingId && rawId !== teachingId) {
    detectedSourceConflicts.push("SOURCE_CONFLICT_TEACHER_ID");
  }
  if (rawUsername && teachingUsername && rawUsername !== teachingUsername) {
    detectedSourceConflicts.push("SOURCE_CONFLICT_USERNAME");
  }
  if (
    hasRealName &&
    hasRealTeachingName &&
    exactNameTones !== teachingExactName
  ) {
    detectedSourceConflicts.push("SOURCE_CONFLICT_DISPLAY_NAME_TONES");
  }

  if (detectedSourceConflicts.length > 0) {
    const candidateIds: string[] = [];
    if (rawId && activeById.has(rawId)) candidateIds.push(rawId);
    if (teachingId && activeById.has(teachingId)) candidateIds.push(teachingId);
    for (const uname of [rawUsername, teachingUsername]) {
      if (!uname) continue;
      for (const m of activeByUsername.get(uname) || []) {
        candidateIds.push(m.lmsTeacherId);
      }
    }
    for (const nm of [exactNameTones, teachingExactName]) {
      if (!nm || UNASSIGNED_NAME_PLACEHOLDERS.has(nm)) continue;
      for (const m of activeByExactName.get(nm) || []) {
        candidateIds.push(m.lmsTeacherId);
      }
    }
    const reason = detectedSourceConflicts.join("; ");
    return makeBlockedResult({
      status: "CONFLICT_REVIEW",
      lmsTeacherId: null,
      displayName: fallbackDisplayName,
      exactName: exactNameTones,
      candidateTeacherIds: candidateIds,
      conflictReason: reason,
      emailBlockedReason: reason,
      matchedTier: null,
    });
  }

  // 3. MULTI_TEACHER ambiguity always requires manager review and blocks email
  if (presenceState === "MULTI_TEACHER") {
    const candidateIds: string[] = [];
    for (const cand of input.multiTeacherCandidates || []) {
      const norm = normalizeVietnameseNamePreserveTones(cand);
      if (!norm) continue;
      for (const m of activeByExactName.get(norm) || []) {
        candidateIds.push(m.lmsTeacherId);
      }
    }
    return makeBlockedResult({
      status: "CONFLICT_REVIEW",
      lmsTeacherId: null,
      displayName:
        fallbackDisplayName !== "Chưa phân công GV"
          ? fallbackDisplayName
          : (input.multiTeacherCandidates || []).filter(Boolean).join(" / ") ||
            "Nhiều GV (cần đối chiếu)",
      exactName: exactNameTones,
      candidateTeacherIds: candidateIds,
      conflictReason: "MULTI_TEACHER_AMBIGUOUS",
      emailBlockedReason: "MULTI_TEACHER_AMBIGUOUS",
      matchedTier: null,
    });
  }

  const effectiveCrossUsername = rawUsername || teachingUsername;
  const effectiveCrossExactName = hasRealName
    ? exactNameTones
    : hasRealTeachingName
    ? teachingExactName
    : "";

  // 4. TIER 1: Exact lmsTeacherId match against active directory
  if (rawId) {
    const activeMatch = activeById.get(rawId);
    if (activeMatch) {
      // Cross-check if provided username or exact name points to a DIFFERENT active teacher
      if (effectiveCrossUsername) {
        const unameMatches = activeByUsername.get(effectiveCrossUsername) || [];
        const matchUname = String(activeMatch.username || "")
          .trim()
          .toLowerCase();
        const usernamePointsElsewhere =
          (unameMatches.length > 0 &&
            !unameMatches.some((t) => t.lmsTeacherId === activeMatch.lmsTeacherId)) ||
          (Boolean(matchUname) && matchUname !== effectiveCrossUsername);
        if (usernamePointsElsewhere) {
          return makeBlockedResult({
            status: "CONFLICT_REVIEW",
            lmsTeacherId: null,
            displayName: fallbackDisplayName,
            exactName: effectiveCrossExactName || exactNameTones,
            candidateTeacherIds: [
              activeMatch.lmsTeacherId,
              ...unameMatches.map((t) => t.lmsTeacherId),
            ],
            conflictReason: "CONFLICT_ID_VS_USERNAME",
            emailBlockedReason: "CONFLICT_ID_VS_USERNAME",
            matchedTier: 1,
          });
        }
      }

      if (effectiveCrossExactName) {
        const nameMatches = activeByExactName.get(effectiveCrossExactName) || [];
        if (
          nameMatches.length > 0 &&
          !nameMatches.some((t) => t.lmsTeacherId === activeMatch.lmsTeacherId)
        ) {
          return makeBlockedResult({
            status: "CONFLICT_REVIEW",
            lmsTeacherId: null,
            displayName: fallbackDisplayName,
            exactName: effectiveCrossExactName,
            candidateTeacherIds: [
              activeMatch.lmsTeacherId,
              ...nameMatches.map((t) => t.lmsTeacherId),
            ],
            conflictReason: "CONFLICT_ID_VS_EXACT_NAME",
            emailBlockedReason: "CONFLICT_ID_VS_EXACT_NAME",
            matchedTier: 1,
          });
        }
      }

      return finalizeVerifiedMatch(activeMatch, "VERIFIED_ID", 1);
    }

    // Explicit lmsTeacherId was supplied but is inactive or missing -> fail closed (no silent Tier 2/3 hijack)
    const inactiveMatch = allById.get(rawId);
    if (inactiveMatch && inactiveMatch.isActive !== 1) {
      return makeBlockedResult({
        status: "CONFLICT_REVIEW",
        lmsTeacherId: rawId,
        username: inactiveMatch.username || rawUsername || undefined,
        displayName: inactiveMatch.fullName || fallbackDisplayName,
        exactName: normalizeVietnameseNamePreserveTones(
          inactiveMatch.fullNameNormalizedTones ||
            inactiveMatch.fullName ||
            fallbackDisplayName
        ),
        conflictReason: "TEACHER_ID_INACTIVE",
        emailBlockedReason: "TEACHER_ID_INACTIVE",
        matchedTier: 1,
      });
    }

    const reason = directoryComplete
      ? "TEACHER_ID_NOT_IN_DIRECTORY"
      : "DIRECTORY_INCOMPLETE";
    return makeBlockedResult({
      status: "UNRESOLVED",
      lmsTeacherId: rawId,
      displayName: fallbackDisplayName,
      exactName: exactNameTones,
      conflictReason: null,
      emailBlockedReason: reason,
      matchedTier: null,
    });
  }

  // 5. TIER 2: Exact lowercase username match against UNIQUE active teacher in directory
  const effectiveUsername = effectiveCrossUsername;
  if (effectiveUsername) {
    const activeMatches = activeByUsername.get(effectiveUsername) || [];
    if (activeMatches.length >= 2) {
      return makeBlockedResult({
        status: "CONFLICT_REVIEW",
        lmsTeacherId: null,
        username: effectiveUsername,
        displayName: fallbackDisplayName,
        exactName: exactNameTones,
        candidateTeacherIds: activeMatches.map((t) => t.lmsTeacherId),
        conflictReason: "DUPLICATE_ACTIVE_USERNAME",
        emailBlockedReason: "DUPLICATE_ACTIVE_USERNAME",
        matchedTier: 2,
      });
    }
    if (activeMatches.length === 1) {
      const matched = activeMatches[0];
      if (effectiveCrossExactName) {
        const nameMatches = activeByExactName.get(effectiveCrossExactName) || [];
        if (
          nameMatches.length > 0 &&
          !nameMatches.some((t) => t.lmsTeacherId === matched.lmsTeacherId)
        ) {
          return makeBlockedResult({
            status: "CONFLICT_REVIEW",
            lmsTeacherId: null,
            username: effectiveUsername,
            displayName: fallbackDisplayName,
            exactName: effectiveCrossExactName,
            candidateTeacherIds: [
              matched.lmsTeacherId,
              ...nameMatches.map((t) => t.lmsTeacherId),
            ],
            conflictReason: "CONFLICT_USERNAME_VS_EXACT_NAME",
            emailBlockedReason: "CONFLICT_USERNAME_VS_EXACT_NAME",
            matchedTier: 2,
          });
        }
      }
      return finalizeVerifiedMatch(matched, "VERIFIED_USERNAME", 2);
    }

    // Username belongs to an inactive teacher -> fail closed
    const inactiveUsernameMatches = allByUsername.get(effectiveUsername) || [];
    if (inactiveUsernameMatches.length > 0) {
      return makeBlockedResult({
        status: "CONFLICT_REVIEW",
        lmsTeacherId: null,
        username: effectiveUsername,
        displayName:
          inactiveUsernameMatches[0].fullName || fallbackDisplayName,
        exactName: normalizeVietnameseNamePreserveTones(
          inactiveUsernameMatches[0].fullNameNormalizedTones ||
            inactiveUsernameMatches[0].fullName ||
            fallbackDisplayName
        ),
        candidateTeacherIds: inactiveUsernameMatches.map((t) => t.lmsTeacherId),
        conflictReason: "TEACHER_USERNAME_INACTIVE",
        emailBlockedReason: "TEACHER_USERNAME_INACTIVE",
        matchedTier: 2,
      });
    }

    // If no display name was provided alongside an unknown username, stop here
    if (!hasRealName && !hasRealTeachingName) {
      const reason = directoryComplete
        ? "TEACHER_USERNAME_NOT_IN_DIRECTORY"
        : "DIRECTORY_INCOMPLETE";
      return makeBlockedResult({
        status: "UNRESOLVED",
        lmsTeacherId: null,
        username: effectiveUsername,
        displayName: fallbackDisplayName,
        exactName: exactNameTones,
        emailBlockedReason: reason,
        matchedTier: null,
      });
    }
  }

  // 6. TIER 3: Exact tone-preserving full name match (normalizeVietnameseNamePreserveTones)
  const targetExactName = hasRealName
    ? exactNameTones
    : hasRealTeachingName
    ? teachingExactName
    : "";

  if (!targetExactName || UNASSIGNED_NAME_PLACEHOLDERS.has(targetExactName)) {
    return makeBlockedResult({
      status: "UNRESOLVED",
      lmsTeacherId: null,
      displayName: fallbackDisplayName,
      exactName: "",
      emailBlockedReason: "TEACHER_UNASSIGNED",
      matchedTier: null,
    });
  }

  const activeNameMatches = activeByExactName.get(targetExactName) || [];
  if (activeNameMatches.length >= 2) {
    return makeBlockedResult({
      status: "CONFLICT_REVIEW",
      lmsTeacherId: null,
      displayName: fallbackDisplayName,
      exactName: targetExactName,
      candidateTeacherIds: activeNameMatches.map((t) => t.lmsTeacherId),
      conflictReason: "DUPLICATE_ACTIVE_EXACT_NAME",
      emailBlockedReason: "DUPLICATE_ACTIVE_EXACT_NAME",
      matchedTier: 3,
    });
  }

  if (activeNameMatches.length === 0) {
    const inactiveNameMatches = allByExactName.get(targetExactName) || [];
    const reason = !directoryComplete
      ? "DIRECTORY_INCOMPLETE"
      : inactiveNameMatches.length > 0
      ? "TEACHER_NAME_INACTIVE"
      : "TEACHER_NOT_IN_DIRECTORY";
    return makeBlockedResult({
      status: "UNRESOLVED",
      lmsTeacherId: null,
      displayName: fallbackDisplayName,
      exactName: targetExactName,
      emailBlockedReason: reason,
      matchedTier: null,
    });
  }

  // Unique active teacher matched by exact tone-preserving name
  const matched = activeNameMatches[0];
  const matchedEmail = sanitizeWorkEmailStrict(matched.workEmail);

  // Check shared workEmail collision even before checking confirmation link
  if (matchedEmail) {
    const sameEmailTeachers = activeByWorkEmail.get(matchedEmail) || [];
    if (sameEmailTeachers.length >= 2) {
      return makeBlockedResult({
        status: "CONFLICT_REVIEW",
        lmsTeacherId: null,
        username: matched.username || undefined,
        displayName: matched.fullName || fallbackDisplayName,
        exactName: targetExactName,
        candidateTeacherIds: sameEmailTeachers.map((t) => t.lmsTeacherId),
        conflictReason: "SHARED_WORK_EMAIL_CONFLICT",
        emailBlockedReason: "SHARED_WORK_EMAIL_CONFLICT",
        matchedTier: 3,
      });
    }
  }

  const activeLink = activeLinkByName.get(targetExactName);
  if (activeLink) {
    const linkedId = String(activeLink.lmsTeacherId || "").trim();
    if (linkedId !== matched.lmsTeacherId) {
      return makeBlockedResult({
        status: "CONFLICT_REVIEW",
        lmsTeacherId: null,
        displayName: matched.fullName || fallbackDisplayName,
        exactName: targetExactName,
        candidateTeacherIds: dedupeStrings([linkedId, matched.lmsTeacherId]),
        conflictReason: "IDENTITY_LINK_TARGET_MISMATCH",
        emailBlockedReason: "IDENTITY_LINK_TARGET_MISMATCH",
        matchedTier: 3,
      });
    }
    return finalizeVerifiedMatch(matched, "VERIFIED_LINKED_NAME", 3);
  }

  // Unique Tier-3 match without confirmed ACTIVE link -> NEEDS_FIRST_CONFIRM (email strictly blocked)
  return makeBlockedResult({
    status: "NEEDS_FIRST_CONFIRM",
    lmsTeacherId: null,
    username: matched.username || undefined,
    displayName: matched.fullName || fallbackDisplayName,
    exactName: targetExactName,
    workEmailMasked: matchedEmail ? maskWorkEmail(matchedEmail) : "",
    candidateTeacherIds: [matched.lmsTeacherId],
    conflictReason: null,
    emailBlockedReason: !directoryComplete
      ? "DIRECTORY_INCOMPLETE"
      : "NEEDS_FIRST_CONFIRM",
    pendingConfirmLinkName: targetExactName,
    candidateTeacherId: matched.lmsTeacherId,
    matchedTier: 3,
  });
}
