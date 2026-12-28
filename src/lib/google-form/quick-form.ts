import type { GoogleFormMappingDto, GoogleFormProfileDto } from "./types";

export const ZALO_SURVEY_KEY = "zalo-class-survey";

// Mapping edits or profile changes must invalidate stale client revisions even within the same second.
export function quickFormRevision(profile: GoogleFormProfileDto, mappings: GoogleFormMappingDto[]) {
  const campusEntries = Object.entries(profile.campusAutoMap || {}).sort(([a], [b]) =>
    a < b ? -1 : a > b ? 1 : 0
  );
  return JSON.stringify([
    profile.id,
    profile.formId,
    profile.formUrl,
    profile.configVersion,
    profile.studentNameQuestion,
    profile.classCodeQuestion,
    campusEntries,
    profile.updatedAt,
    mappings.map((m) => [m.id, m.question, m.fieldType, m.value, m.sortOrder, m.updatedAt]),
  ]);
}

export function currentFormWeek(nowMs = Date.now()): string {
  const vn = new Date(nowMs + 7 * 60 * 60 * 1000);
  const day = new Date(Date.UTC(vn.getUTCFullYear(), vn.getUTCMonth(), vn.getUTCDate()));
  day.setUTCDate(day.getUTCDate() + 4 - (day.getUTCDay() || 7));
  const year = day.getUTCFullYear();
  const week = Math.ceil(((day.getTime() - Date.UTC(year, 0, 1)) / 86400000 + 1) / 7);
  return `${year}-W${String(week).padStart(2, "0")}`;
}
