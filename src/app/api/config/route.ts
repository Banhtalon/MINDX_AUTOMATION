import crypto from "node:crypto";
import { NextResponse } from "next/server";
import {
  ConfigFileCorruptError,
  getClassSyllabusOverrides,
  getCoursesSyllabus,
  getGradingRubrics,
  getQuickTags,
  getZaloTemplates,
  saveClassSyllabusOverrides,
  saveCoursesSyllabus,
  saveGradingRubrics,
  saveQuickTags,
  saveZaloTemplates,
  type CourseSession,
  type CourseSessionBuildGuide,
  type CourseSyllabus,
  type GradingCriterion,
  type GradingRubric,
  type QuickTag,
  type QuickTagCategory,
  type SyllabusContentStatus,
  type ZaloTemplate,
} from "@/lib/db/json-config";
import { isLegoRoboticsClassCodePure } from "@/lib/checkpoint/competency-specs";
import { isHomeworkRubricId } from "@/lib/checkpoint/checkpoint-column-resolver";
import { getDefaultCheckpointSessions } from "@/lib/quick-tags";
import { validateLocalRequest } from "@/lib/security/local-guard";
import { sanitizeErrorMessage } from "@/lib/security/secret-redactor";

export const dynamic = "force-dynamic";

const MAX_RECENT_COURSES_SNAPSHOTS = 32;
const recentCoursesSnapshots: Array<{
  revision: string;
  courses: CourseSyllabus[];
}> = [];

function computeConfigSectionRevision(data: unknown): string {
  return crypto
    .createHash("sha256")
    .update(JSON.stringify(data ?? null))
    .digest("hex");
}

function recordObservedCoursesSnapshot(courses: CourseSyllabus[]): string {
  const revision = computeConfigSectionRevision(courses);
  const existingIdx = recentCoursesSnapshots.findIndex(
    (entry) => entry.revision === revision
  );
  if (existingIdx >= 0) {
    const [item] = recentCoursesSnapshots.splice(existingIdx, 1);
    recentCoursesSnapshots.push(item);
    return revision;
  }
  recentCoursesSnapshots.push({
    revision,
    courses: structuredClone(courses),
  });
  while (recentCoursesSnapshots.length > MAX_RECENT_COURSES_SNAPSHOTS) {
    recentCoursesSnapshots.shift();
  }
  return revision;
}

const sectionUpdatedAtByRev = new Map<string, string>();
const lastIssuedMsBySection = new Map<string, number>();

function getOrAssignUpdatedAtForRevision(sectionKey: string, revision: string): string {
  const mapKey = `${sectionKey}::${revision}`;
  const existing = sectionUpdatedAtByRev.get(mapKey);
  if (existing) return existing;
  const prevMs = lastIssuedMsBySection.get(sectionKey) ?? 0;
  const nextMs = Math.max(Date.now(), prevMs + 1);
  lastIssuedMsBySection.set(sectionKey, nextMs);
  const iso = new Date(nextMs).toISOString();
  sectionUpdatedAtByRev.set(mapKey, iso);
  if (sectionUpdatedAtByRev.size > 128) {
    const oldestKey = sectionUpdatedAtByRev.keys().next().value;
    if (oldestKey) sectionUpdatedAtByRev.delete(oldestKey);
  }
  return iso;
}

function validateOptionalHttpUrl(
  rawUrl: unknown,
  fieldLabel: string,
  scopeLabel: string
): { ok: true; url: string } | { ok: false; error: string } {
  if (rawUrl !== undefined && rawUrl !== null && typeof rawUrl !== "string") {
    return {
      ok: false,
      error: `${fieldLabel} của ${scopeLabel} phải là chuỗi ký tự hợp lệ.`,
    };
  }
  const url = typeof rawUrl === "string" ? rawUrl.trim() : "";
  if (url) {
    if (url.length > 2048) {
      return {
        ok: false,
        error: `${fieldLabel} của ${scopeLabel} không được vượt quá 2048 ký tự.`,
      };
    }
    let isValid = false;
    if (!/\s/.test(url)) {
      try {
        const parsedUrl = new URL(url);
        isValid = parsedUrl.protocol === "http:" || parsedUrl.protocol === "https:";
      } catch {
        isValid = false;
      }
    }
    if (!isValid) {
      return {
        ok: false,
        error: `${fieldLabel} của ${scopeLabel} phải là đường dẫn http:// hoặc https:// hợp lệ (không chứa khoảng trắng).`,
      };
    }
  }
  return { ok: true, url };
}

function validateOptionalShortText(
  rawVal: unknown,
  maxLength: number,
  fieldLabel: string,
  scopeLabel: string
): { ok: true; value: string } | { ok: false; error: string } {
  if (rawVal !== undefined && rawVal !== null && typeof rawVal !== "string") {
    return {
      ok: false,
      error: `${fieldLabel} của ${scopeLabel} phải là chuỗi ký tự hợp lệ.`,
    };
  }
  const value = typeof rawVal === "string" ? rawVal.trim() : "";
  if (value.length > maxLength) {
    return {
      ok: false,
      error: `${fieldLabel} của ${scopeLabel} không được vượt quá ${maxLength} ký tự.`,
    };
  }
  return { ok: true, value };
}

function validateOptionalContentStatus(
  rawVal: unknown,
  scopeLabel: string
): { ok: true; value: SyllabusContentStatus | undefined } | { ok: false; error: string } {
  if (rawVal === undefined || rawVal === null) {
    return { ok: true, value: undefined };
  }
  if (typeof rawVal !== "string") {
    return {
      ok: false,
      error: `Trạng thái xác minh (contentStatus) của ${scopeLabel} phải là 'VERIFIED' hoặc 'PENDING_VERIFICATION'.`,
    };
  }
  const trimmed = rawVal.trim().toUpperCase();
  if (!trimmed) {
    return { ok: true, value: undefined };
  }
  if (trimmed !== "VERIFIED" && trimmed !== "PENDING_VERIFICATION") {
    return {
      ok: false,
      error: `Trạng thái xác minh (contentStatus='${rawVal}') của ${scopeLabel} không hợp lệ. Chỉ chấp nhận 'VERIFIED' hoặc 'PENDING_VERIFICATION'.`,
    };
  }
  return { ok: true, value: trimmed };
}

function validateOptionalStringArray(
  rawVal: unknown,
  maxItems: number,
  maxItemLength: number,
  fieldLabel: string,
  scopeLabel: string
): { ok: true; items: string[] } | { ok: false; error: string } {
  if (rawVal === undefined || rawVal === null) {
    return { ok: true, items: [] };
  }
  if (!Array.isArray(rawVal)) {
    return {
      ok: false,
      error: `${fieldLabel} của ${scopeLabel} phải là mảng chuỗi hợp lệ.`,
    };
  }
  const items: string[] = [];
  for (const el of rawVal) {
    if (typeof el !== "string") {
      return {
        ok: false,
        error: `Mỗi phần tử trong ${fieldLabel} của ${scopeLabel} phải là chuỗi ký tự.`,
      };
    }
    const clean = el.trim();
    if (!clean) continue;
    if (clean.length > maxItemLength) {
      return {
        ok: false,
        error: `Mỗi mục trong ${fieldLabel} của ${scopeLabel} không được vượt quá ${maxItemLength} ký tự.`,
      };
    }
    items.push(clean);
  }
  if (items.length > maxItems) {
    return {
      ok: false,
      error: `${fieldLabel} của ${scopeLabel} không được vượt quá ${maxItems} mục.`,
    };
  }
  return { ok: true, items };
}

function validateOptionalBuildGuides(
  rawVal: unknown,
  scopeLabel: string
): { ok: true; items: CourseSessionBuildGuide[] } | { ok: false; error: string } {
  if (rawVal === undefined || rawVal === null) {
    return { ok: true, items: [] };
  }
  if (!Array.isArray(rawVal)) {
    return {
      ok: false,
      error: `Danh sách hướng dẫn lắp ráp (buildGuides) của ${scopeLabel} phải là mảng hợp lệ.`,
    };
  }
  if (rawVal.length > 20) {
    return {
      ok: false,
      error: `Danh sách hướng dẫn lắp ráp (buildGuides) của ${scopeLabel} không được vượt quá 20 mục.`,
    };
  }
  const items: CourseSessionBuildGuide[] = [];
  for (let idx = 0; idx < rawVal.length; idx++) {
    const entry = rawVal[idx];
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
      return {
        ok: false,
        error: `Mục hướng dẫn #${idx + 1} trong buildGuides của ${scopeLabel} phải là đối tượng { title, url }.`,
      };
    }
    const titleCheck = validateOptionalShortText(
      (entry as Record<string, unknown>).title,
      200,
      `Tiêu đề hướng dẫn #${idx + 1}`,
      scopeLabel
    );
    if (!titleCheck.ok) return titleCheck;
    const urlCheck = validateOptionalHttpUrl(
      (entry as Record<string, unknown>).url,
      `Đường dẫn hướng dẫn #${idx + 1}`,
      scopeLabel
    );
    if (!urlCheck.ok) return urlCheck;
    if (!titleCheck.value && !urlCheck.url) continue;
    if (!titleCheck.value || !urlCheck.url) {
      return {
        ok: false,
        error: `Mục hướng dẫn #${idx + 1} trong buildGuides của ${scopeLabel} phải có đủ cả tiêu đề (title) và đường dẫn http/https (url).`,
      };
    }
    items.push({ title: titleCheck.value, url: urlCheck.url });
  }
  return { ok: true, items };
}

function validateStudyMaterialsFields(
  rawUrl: unknown,
  rawLabel: unknown,
  scopeLabel: string
): { ok: true; url: string; label: string } | { ok: false; error: string } {
  const urlCheck = validateOptionalHttpUrl(
    rawUrl,
    "Link tài liệu / học liệu (studyMaterialsUrl)",
    scopeLabel
  );
  if (!urlCheck.ok) return urlCheck;
  const labelCheck = validateOptionalShortText(
    rawLabel,
    200,
    "Nhãn hiển thị tài liệu (studyMaterialsLabel)",
    scopeLabel
  );
  if (!labelCheck.ok) return labelCheck;
  return { ok: true, url: urlCheck.url, label: labelCheck.value };
}

function matchesExpectedToken(
  body: Record<string, unknown>,
  sectionKey: string,
  currentRevision: string
): { hasToken: boolean; matches: boolean; currentUpdatedAt: string } {
  const currentUpdatedAt = getOrAssignUpdatedAtForRevision(sectionKey, currentRevision);
  const rawExpectedRev =
    typeof body.expectedRevision === "string" && body.expectedRevision.trim().length > 0
      ? body.expectedRevision.trim()
      : null;
  if (rawExpectedRev !== null) {
    return {
      hasToken: true,
      matches: rawExpectedRev === currentRevision,
      currentUpdatedAt,
    };
  }
  const rawPrevUpdatedAt =
    typeof body.previousUpdatedAt === "string" && body.previousUpdatedAt.trim().length > 0
      ? body.previousUpdatedAt.trim()
      : null;
  if (rawPrevUpdatedAt !== null) {
    return {
      hasToken: true,
      matches:
        rawPrevUpdatedAt === currentUpdatedAt || rawPrevUpdatedAt === currentRevision,
      currentUpdatedAt,
    };
  }
  return { hasToken: false, matches: true, currentUpdatedAt };
}

const ALLOWED_CONFIG_SECTIONS = [
  "courses",
  "rubrics",
  "quickTags",
  "zaloTemplates",
  "classSyllabusOverrides",
] as const;
type ConfigSectionKey = (typeof ALLOWED_CONFIG_SECTIONS)[number];
const ALLOWED_CONFIG_SECTIONS_SET = new Set<string>(ALLOWED_CONFIG_SECTIONS);

export async function GET(req: Request) {
  const guard = validateLocalRequest(req);
  if (guard) return guard;

  try {
    const url = new URL(req.url);
    const sectionParams = url.searchParams.getAll("sections");
    const requestedSections = new Set<ConfigSectionKey>();

    if (sectionParams.length === 0) {
      for (const s of ALLOWED_CONFIG_SECTIONS) {
        requestedSections.add(s);
      }
    } else {
      const invalidTokens: string[] = [];
      for (const rawParam of sectionParams) {
        for (const rawPart of rawParam.split(",")) {
          const token = rawPart.trim();
          if (!token) {
            invalidTokens.push("(rỗng)");
            continue;
          }
          if (!ALLOWED_CONFIG_SECTIONS_SET.has(token)) {
            invalidTokens.push(token);
            continue;
          }
          requestedSections.add(token as ConfigSectionKey);
        }
      }
      if (invalidTokens.length > 0 || requestedSections.size === 0) {
        return NextResponse.json(
          {
            success: false,
            error: `Tham số sections không hợp lệ (${invalidTokens.join(", ") || "rỗng"}). Chỉ chấp nhận tập con của: courses, rubrics, quickTags, zaloTemplates, classSyllabusOverrides.`,
          },
          { status: 400 }
        );
      }
    }

    const payload: Record<string, unknown> = { success: true };
    const revisions: Partial<Record<ConfigSectionKey, string>> = {};
    const updatedAtBySection: Partial<Record<ConfigSectionKey, string>> = {};

    if (requestedSections.has("courses")) {
      const courses = getCoursesSyllabus();
      const coursesRev = recordObservedCoursesSnapshot(courses);
      revisions.courses = coursesRev;
      updatedAtBySection.courses = getOrAssignUpdatedAtForRevision("courses", coursesRev);
      payload.courses = courses;
    }
    if (requestedSections.has("rubrics")) {
      const rubrics = getGradingRubrics();
      const rubricsRev = computeConfigSectionRevision(rubrics);
      revisions.rubrics = rubricsRev;
      updatedAtBySection.rubrics = getOrAssignUpdatedAtForRevision("rubrics", rubricsRev);
      payload.rubrics = rubrics;
    }
    if (requestedSections.has("quickTags")) {
      const quickTags = getQuickTags();
      const quickTagsRev = computeConfigSectionRevision(quickTags);
      revisions.quickTags = quickTagsRev;
      updatedAtBySection.quickTags = getOrAssignUpdatedAtForRevision("quickTags", quickTagsRev);
      payload.quickTags = quickTags;
    }
    if (requestedSections.has("zaloTemplates")) {
      const zaloTemplates = getZaloTemplates();
      const zaloRev = computeConfigSectionRevision(zaloTemplates);
      revisions.zaloTemplates = zaloRev;
      updatedAtBySection.zaloTemplates = getOrAssignUpdatedAtForRevision("zaloTemplates", zaloRev);
      payload.zaloTemplates = zaloTemplates;
    }
    if (requestedSections.has("classSyllabusOverrides")) {
      const classSyllabusOverrides = getClassSyllabusOverrides();
      const overridesRev = computeConfigSectionRevision(classSyllabusOverrides);
      revisions.classSyllabusOverrides = overridesRev;
      updatedAtBySection.classSyllabusOverrides = getOrAssignUpdatedAtForRevision(
        "classSyllabusOverrides",
        overridesRev
      );
      payload.classSyllabusOverrides = classSyllabusOverrides;
    }

    payload.revisions = revisions;
    if (updatedAtBySection.courses) {
      payload.updatedAt = updatedAtBySection.courses;
    }
    payload.updatedAtBySection = updatedAtBySection;

    return NextResponse.json(payload);
  } catch (err) {
    if (err instanceof ConfigFileCorruptError) {
      return NextResponse.json(
        {
          success: false,
          code: "CONFIG_FILE_CORRUPT",
          fileName: err.fileName,
          error: sanitizeErrorMessage(err),
        },
        { status: 500 }
      );
    }
    return NextResponse.json(
      {
        success: false,
        error: sanitizeErrorMessage(err),
      },
      { status: 500 }
    );
  }
}

export async function POST(req: Request) {
  const guard = validateLocalRequest(req);
  if (guard) return guard;

  try {
    let rawText = "";
    try {
      rawText = await req.text();
    } catch {
      return NextResponse.json(
        { success: false, error: "Không thể đọc nội dung JSON gửi lên." },
        { status: 400 }
      );
    }

    let body: any;
    try {
      body = JSON.parse(rawText, (_key, value) => {
        if (typeof value === "number" && !Number.isFinite(value)) {
          throw new Error("Giá trị số vượt ngưỡng hữu hạn cho phép (Infinity/NaN).");
        }
        return value;
      });
    } catch (parseErr) {
      return NextResponse.json(
        {
          success: false,
          error:
            sanitizeErrorMessage(parseErr instanceof Error ? parseErr : "Payload JSON không hợp lệ."),
        },
        { status: 400 }
      );
    }

    const section = typeof body?.section === "string" ? body.section.trim() : "";

    if (section === "courses") {
      if (!Array.isArray(body.courses) || body.courses.length === 0) {
        return NextResponse.json(
          {
            success: false,
            error: "Danh sách khóa học (courses) phải là mảng và có ít nhất 1 khóa học.",
          },
          { status: 400 }
        );
      }

      const normalizedCourses: CourseSyllabus[] = [];
      const seenCodes = new Set<string>();

      for (const rawCourse of body.courses) {
        if (
          !rawCourse ||
          typeof rawCourse !== "object" ||
          Array.isArray(rawCourse) ||
          typeof rawCourse.courseCode !== "string" ||
          typeof rawCourse.courseName !== "string"
        ) {
          return NextResponse.json(
            {
              success: false,
              error: "Mã khóa học (courseCode) và Tên khóa học (courseName) phải là chuỗi ký tự hợp lệ.",
            },
            { status: 400 }
          );
        }

        const courseCode = rawCourse.courseCode.trim().toUpperCase();
        const courseName = rawCourse.courseName.trim();
        const description =
          typeof rawCourse.description === "string" ? rawCourse.description.trim() : "";

        if (!courseCode || !courseName) {
          return NextResponse.json(
            {
              success: false,
              error: "Mỗi khóa học bắt buộc phải có Mã khóa (courseCode) và Tên khóa (courseName).",
            },
            { status: 400 }
          );
        }

        if (seenCodes.has(courseCode)) {
          return NextResponse.json(
            {
              success: false,
              error: `Mã khóa học '${courseCode}' bị trùng lặp trong danh sách.`,
            },
            { status: 400 }
          );
        }
        seenCodes.add(courseCode);

        if (!Array.isArray(rawCourse.sessions) || rawCourse.sessions.length === 0) {
          return NextResponse.json(
            {
              success: false,
              error: `Khóa học '${courseCode}' phải có danh sách buổi học (sessions) hợp lệ (ít nhất 1 buổi).`,
            },
            { status: 400 }
          );
        }

        const seenSessionNumbers = new Set<number>();
        const sessions: CourseSession[] = [];

        for (const s of rawCourse.sessions) {
          if (!s || typeof s !== "object" || Array.isArray(s)) {
            return NextResponse.json(
              {
                success: false,
                error: `Dữ liệu buổi học trong khóa '${courseCode}' không hợp lệ.`,
              },
              { status: 400 }
            );
          }

          if (
            typeof s.sessionNumber !== "number" ||
            !Number.isInteger(s.sessionNumber) ||
            s.sessionNumber < 1
          ) {
            return NextResponse.json(
              {
                success: false,
                error: `Số thứ tự buổi học (sessionNumber) trong khóa '${courseCode}' phải là số nguyên dương (>= 1).`,
              },
              { status: 400 }
            );
          }

          if (seenSessionNumbers.has(s.sessionNumber)) {
            return NextResponse.json(
              {
                success: false,
                error: `Khóa học '${courseCode}' có số buổi học (sessionNumber=${s.sessionNumber}) bị trùng lặp.`,
              },
              { status: 400 }
            );
          }
          seenSessionNumbers.add(s.sessionNumber);

          if (typeof s.topic !== "string" || !s.topic.trim()) {
            return NextResponse.json(
              {
                success: false,
                error: `Buổi ${s.sessionNumber} của khóa '${courseCode}' bắt buộc phải có chủ đề (topic) không rỗng.`,
              },
              { status: 400 }
            );
          }

          const keyKnowledge = Array.isArray(s.keyKnowledge)
            ? s.keyKnowledge
                .filter((k: unknown) => typeof k === "string")
                .map((k: string) => k.trim())
                .filter(Boolean)
            : typeof s.keyKnowledge === "string"
            ? s.keyKnowledge
                .split(/\r?\n|,/)
                .map((k: string) => k.trim())
                .filter(Boolean)
            : [];

          const sessScope = `buổi ${s.sessionNumber} khóa '${courseCode}'`;
          const sessMaterials = validateStudyMaterialsFields(
            s.studyMaterialsUrl,
            s.studyMaterialsLabel,
            sessScope
          );
          if (!sessMaterials.ok) {
            return NextResponse.json({ success: false, error: sessMaterials.error }, { status: 400 });
          }

          const slideUrlCheck = validateOptionalHttpUrl(s.slideUrl, "Link Slide (slideUrl)", sessScope);
          if (!slideUrlCheck.ok) {
            return NextResponse.json({ success: false, error: slideUrlCheck.error }, { status: 400 });
          }

          const reviewDocUrlCheck = validateOptionalHttpUrl(
            s.reviewDocUrl,
            "Link tài liệu ôn tập (reviewDocUrl)",
            sessScope
          );
          if (!reviewDocUrlCheck.ok) {
            return NextResponse.json({ success: false, error: reviewDocUrlCheck.error }, { status: 400 });
          }

          const reviewDocLabelCheck = validateOptionalShortText(
            s.reviewDocLabel,
            200,
            "Nhãn tài liệu ôn tập (reviewDocLabel)",
            sessScope
          );
          if (!reviewDocLabelCheck.ok) {
            return NextResponse.json({ success: false, error: reviewDocLabelCheck.error }, { status: 400 });
          }

          const hardwareCheck = validateOptionalStringArray(
            s.hardwareAndCommands,
            30,
            300,
            "Phần cứng & câu lệnh (hardwareAndCommands)",
            sessScope
          );
          if (!hardwareCheck.ok) {
            return NextResponse.json({ success: false, error: hardwareCheck.error }, { status: 400 });
          }

          const objectivesCheck = validateOptionalStringArray(
            s.objectives,
            30,
            300,
            "Mục tiêu buổi học (objectives)",
            sessScope
          );
          if (!objectivesCheck.ok) {
            return NextResponse.json({ success: false, error: objectivesCheck.error }, { status: 400 });
          }

          const buildGuidesCheck = validateOptionalBuildGuides(s.buildGuides, sessScope);
          if (!buildGuidesCheck.ok) {
            return NextResponse.json({ success: false, error: buildGuidesCheck.error }, { status: 400 });
          }

          const parentQuestionsCheck = validateOptionalStringArray(
            s.parentDiscussionQuestions,
            20,
            300,
            "Câu hỏi gợi ý phụ huynh (parentDiscussionQuestions)",
            sessScope
          );
          if (!parentQuestionsCheck.ok) {
            return NextResponse.json({ success: false, error: parentQuestionsCheck.error }, { status: 400 });
          }

          const studentBookPagesCheck = validateOptionalShortText(
            s.studentBookPages,
            80,
            "Trang sách học viên (studentBookPages)",
            sessScope
          );
          if (!studentBookPagesCheck.ok) {
            return NextResponse.json({ success: false, error: studentBookPagesCheck.error }, { status: 400 });
          }

          const sessStatusCheck = validateOptionalContentStatus(s.contentStatus, sessScope);
          if (!sessStatusCheck.ok) {
            return NextResponse.json({ success: false, error: sessStatusCheck.error }, { status: 400 });
          }

          sessions.push({
            sessionNumber: s.sessionNumber,
            topic: s.topic.trim(),
            keyKnowledge,
            homeworkBrief: typeof s.homeworkBrief === "string" ? s.homeworkBrief.trim() : "",
            ...(sessMaterials.url ? { studyMaterialsUrl: sessMaterials.url } : {}),
            ...(sessMaterials.label ? { studyMaterialsLabel: sessMaterials.label } : {}),
            ...(slideUrlCheck.url ? { slideUrl: slideUrlCheck.url } : {}),
            ...(reviewDocUrlCheck.url ? { reviewDocUrl: reviewDocUrlCheck.url } : {}),
            ...(reviewDocLabelCheck.value ? { reviewDocLabel: reviewDocLabelCheck.value } : {}),
            ...(hardwareCheck.items.length > 0 ? { hardwareAndCommands: hardwareCheck.items } : {}),
            ...(objectivesCheck.items.length > 0 ? { objectives: objectivesCheck.items } : {}),
            ...(buildGuidesCheck.items.length > 0 ? { buildGuides: buildGuidesCheck.items } : {}),
            ...(parentQuestionsCheck.items.length > 0
              ? { parentDiscussionQuestions: parentQuestionsCheck.items }
              : {}),
            ...(studentBookPagesCheck.value ? { studentBookPages: studentBookPagesCheck.value } : {}),
            ...(sessStatusCheck.value ? { contentStatus: sessStatusCheck.value } : {}),
          });
        }

        sessions.sort((a, b) => a.sessionNumber - b.sessionNumber);

        let checkpointSessions: number[] | undefined;
        if (Array.isArray(rawCourse.checkpointSessions)) {
          const parsedCheckpoints: number[] = (rawCourse.checkpointSessions as unknown[])
            .map((n: unknown) => Number(n))
            .filter((n: number) => Number.isInteger(n) && n >= 1 && n <= 13);
          checkpointSessions = Array.from(new Set<number>(parsedCheckpoints)).sort(
            (a: number, b: number) => a - b
          );
        } else {
          checkpointSessions = getDefaultCheckpointSessions(courseCode);
        }

        const courseScope = `khóa '${courseCode}'`;
        const courseMaterials = validateStudyMaterialsFields(
          rawCourse.studyMaterialsUrl,
          rawCourse.studyMaterialsLabel,
          courseScope
        );
        if (!courseMaterials.ok) {
          return NextResponse.json({ success: false, error: courseMaterials.error }, { status: 400 });
        }
        const platformCheck = validateOptionalShortText(
          rawCourse.platform,
          120,
          "Nền tảng / bộ công cụ (platform)",
          courseScope
        );
        if (!platformCheck.ok) {
          return NextResponse.json({ success: false, error: platformCheck.error }, { status: 400 });
        }
        const studentBookUrlCheck = validateOptionalHttpUrl(
          rawCourse.studentBookUrl,
          "Link sách học viên (studentBookUrl)",
          courseScope
        );
        if (!studentBookUrlCheck.ok) {
          return NextResponse.json({ success: false, error: studentBookUrlCheck.error }, { status: 400 });
        }
        const studentBookLabelCheck = validateOptionalShortText(
          rawCourse.studentBookLabel,
          200,
          "Nhãn sách học viên (studentBookLabel)",
          courseScope
        );
        if (!studentBookLabelCheck.ok) {
          return NextResponse.json({ success: false, error: studentBookLabelCheck.error }, { status: 400 });
        }
        const courseStatusCheck = validateOptionalContentStatus(
          rawCourse.contentStatus,
          courseScope
        );
        if (!courseStatusCheck.ok) {
          return NextResponse.json({ success: false, error: courseStatusCheck.error }, { status: 400 });
        }

        const studyMaterialsUrl = courseMaterials.url;
        const studyMaterialsLabel = courseMaterials.label;

        normalizedCourses.push({
          courseCode,
          courseName,
          description,
          checkpointSessions,
          ...(studyMaterialsUrl ? { studyMaterialsUrl } : {}),
          ...(studyMaterialsLabel ? { studyMaterialsLabel } : {}),
          ...(platformCheck.value ? { platform: platformCheck.value } : {}),
          ...(studentBookUrlCheck.url ? { studentBookUrl: studentBookUrlCheck.url } : {}),
          ...(studentBookLabelCheck.value ? { studentBookLabel: studentBookLabelCheck.value } : {}),
          ...(courseStatusCheck.value ? { contentStatus: courseStatusCheck.value } : {}),
          sessions,
        });
      }

      const currentStored = getCoursesSyllabus();
      const currentRevision = recordObservedCoursesSnapshot(currentStored);
      const tokenCheck = matchesExpectedToken(body, "courses", currentRevision);

      if (tokenCheck.hasToken) {
        if (!tokenCheck.matches) {
          return NextResponse.json(
            {
              success: false,
              conflict: true,
              currentRevision,
              currentUpdatedAt: tokenCheck.currentUpdatedAt,
              error:
                "Phát hiện xung đột cập nhật đồng thời (409 Conflict): dữ liệu khóa học đã được phiên khác thay đổi. Vui lòng tải lại trước khi lưu.",
            },
            { status: 409 }
          );
        }
      } else {
        for (const snapshotEntry of recentCoursesSnapshots) {
          if (snapshotEntry.revision === currentRevision) continue;
          const baseList = snapshotEntry.courses;
          for (const inc of normalizedCourses) {
            const base = baseList.find((c) => c.courseCode === inc.courseCode);
            const curr = currentStored.find((c) => c.courseCode === inc.courseCode);
            if (base && curr) {
              const revertedName =
                curr.courseName !== base.courseName && inc.courseName === base.courseName;
              const revertedDesc =
                curr.description !== base.description && inc.description === base.description;
              const revertedSessions =
                JSON.stringify(curr.sessions) !== JSON.stringify(base.sessions) &&
                JSON.stringify(inc.sessions) === JSON.stringify(base.sessions);
              const revertedCheckpoints =
                JSON.stringify(curr.checkpointSessions ?? []) !==
                  JSON.stringify(base.checkpointSessions ?? []) &&
                JSON.stringify(inc.checkpointSessions ?? []) ===
                  JSON.stringify(base.checkpointSessions ?? []);
              const revertedMaterialsUrl =
                (curr.studyMaterialsUrl ?? "") !== (base.studyMaterialsUrl ?? "") &&
                (inc.studyMaterialsUrl ?? "") === (base.studyMaterialsUrl ?? "");
              const revertedMaterialsLabel =
                (curr.studyMaterialsLabel ?? "") !== (base.studyMaterialsLabel ?? "") &&
                (inc.studyMaterialsLabel ?? "") === (base.studyMaterialsLabel ?? "");
              const revertedExtendedCourseMeta =
                ((curr.platform ?? "") !== (base.platform ?? "") &&
                  (inc.platform ?? "") === (base.platform ?? "")) ||
                ((curr.studentBookUrl ?? "") !== (base.studentBookUrl ?? "") &&
                  (inc.studentBookUrl ?? "") === (base.studentBookUrl ?? "")) ||
                ((curr.studentBookLabel ?? "") !== (base.studentBookLabel ?? "") &&
                  (inc.studentBookLabel ?? "") === (base.studentBookLabel ?? "")) ||
                ((curr.contentStatus ?? "") !== (base.contentStatus ?? "") &&
                  (inc.contentStatus ?? "") === (base.contentStatus ?? ""));
              const revertedSessionMaterials = curr.sessions.some((cs) => {
                const bs = base.sessions.find((x) => x.sessionNumber === cs.sessionNumber);
                const is = inc.sessions.find((x) => x.sessionNumber === cs.sessionNumber);
                if (!bs || !is) return false;
                const revUrl =
                  (cs.studyMaterialsUrl ?? "") !== (bs.studyMaterialsUrl ?? "") &&
                  (is.studyMaterialsUrl ?? "") === (bs.studyMaterialsUrl ?? "");
                const revLabel =
                  (cs.studyMaterialsLabel ?? "") !== (bs.studyMaterialsLabel ?? "") &&
                  (is.studyMaterialsLabel ?? "") === (bs.studyMaterialsLabel ?? "");
                return revUrl || revLabel;
              });

              if (
                revertedName ||
                revertedDesc ||
                revertedSessions ||
                revertedCheckpoints ||
                revertedMaterialsUrl ||
                revertedMaterialsLabel ||
                revertedExtendedCourseMeta ||
                revertedSessionMaterials
              ) {
                return NextResponse.json(
                  {
                    success: false,
                    conflict: true,
                    currentRevision,
                    error:
                      "Phát hiện xung đột cập nhật đồng thời (409 Conflict): dữ liệu khóa học đã được phiên khác thay đổi. Vui lòng tải lại trước khi lưu.",
                  },
                  { status: 409 }
                );
              }
            }
          }
        }
      }

      saveCoursesSyllabus(normalizedCourses);
      const savedCourses = getCoursesSyllabus();
      const newRevision = recordObservedCoursesSnapshot(savedCourses);

      return NextResponse.json({
        success: true,
        message: `Đã lưu thành công ${normalizedCourses.length} khóa học vào giáo trình.`,
        courses: savedCourses,
        revision: newRevision,
        revisions: {
          courses: newRevision,
        },
      });
    }

    if (section === "rubrics") {
      if (!Array.isArray(body.rubrics) || body.rubrics.length === 0) {
        return NextResponse.json(
          {
            success: false,
            error: "Danh sách Barem (rubrics) phải là mảng và có ít nhất 1 Barem.",
          },
          { status: 400 }
        );
      }

      const normalizedRubrics: GradingRubric[] = [];
      const seenRubricIds = new Set<string>();

      for (const rawRubric of body.rubrics) {
        if (
          !rawRubric ||
          typeof rawRubric !== "object" ||
          Array.isArray(rawRubric) ||
          typeof rawRubric.rubricId !== "string" ||
          typeof rawRubric.courseCode !== "string" ||
          typeof rawRubric.assignmentTitle !== "string"
        ) {
          return NextResponse.json(
            {
              success: false,
              error:
                "Mỗi Barem bắt buộc phải có Mã Barem (rubricId), Mã khóa (courseCode) và Tiêu đề bài tập (assignmentTitle) kiểu chuỗi hợp lệ.",
            },
            { status: 400 }
          );
        }

        if (
          typeof rawRubric.sessionNumber !== "number" ||
          !Number.isInteger(rawRubric.sessionNumber) ||
          rawRubric.sessionNumber < 1
        ) {
          return NextResponse.json(
            {
              success: false,
              error: "Số buổi học (sessionNumber) của Barem phải là số nguyên dương (>= 1).",
            },
            { status: 400 }
          );
        }

        const rubricId = rawRubric.rubricId.trim();
        const courseCode = rawRubric.courseCode.trim().toUpperCase();
        const sessionNumber = rawRubric.sessionNumber;
        const assignmentTitle = rawRubric.assignmentTitle.trim();
        const assignmentPrompt =
          typeof rawRubric.assignmentPrompt === "string" ? rawRubric.assignmentPrompt.trim() : "";

        if (!rubricId || !courseCode || !assignmentTitle) {
          return NextResponse.json(
            {
              success: false,
              error:
                "Mỗi Barem bắt buộc phải có Mã Barem (rubricId), Mã khóa (courseCode) và Tiêu đề bài tập (assignmentTitle).",
            },
            { status: 400 }
          );
        }

        let lessonKind: GradingRubric["lessonKind"];
        if (rawRubric.lessonKind !== undefined && rawRubric.lessonKind !== null) {
          if (typeof rawRubric.lessonKind !== "string") {
            return NextResponse.json(
              {
                success: false,
                error: `Loại bài chấm (lessonKind) của Barem '${rubricId}' phải là chuỗi 'CHECKPOINT' hoặc 'HOMEWORK'.`,
              },
              { status: 400 }
            );
          }
          const normalizedKind = rawRubric.lessonKind.trim().toUpperCase();
          if (normalizedKind !== "") {
            if (normalizedKind !== "CHECKPOINT" && normalizedKind !== "HOMEWORK") {
              return NextResponse.json(
                {
                  success: false,
                  error: `Loại bài chấm (lessonKind='${rawRubric.lessonKind}') của Barem '${rubricId}' không hợp lệ. Chỉ chấp nhận 'CHECKPOINT' hoặc 'HOMEWORK'.`,
                },
                { status: 400 }
              );
            }
            if (normalizedKind === "CHECKPOINT" && isHomeworkRubricId(rubricId)) {
              return NextResponse.json(
                {
                  success: false,
                  error: `Barem '${rubricId}' mang hậu tố bài tập về nhà (_HW_) nhưng lại gắn loại 'CHECKPOINT'.`,
                },
                { status: 400 }
              );
            }
            lessonKind = normalizedKind;
          }
        }

        const rubricIdKey = rubricId.toUpperCase();
        if (seenRubricIds.has(rubricIdKey)) {
          return NextResponse.json(
            {
              success: false,
              error: `Mã Barem '${rubricId}' bị trùng lặp.`,
            },
            { status: 400 }
          );
        }
        seenRubricIds.add(rubricIdKey);

        if (!Array.isArray(rawRubric.criteria) || rawRubric.criteria.length === 0) {
          return NextResponse.json(
            {
              success: false,
              error: `Barem '${rubricId}' phải có ít nhất 1 tiêu chí chấm điểm.`,
            },
            { status: 400 }
          );
        }

        const seenCriterionIds = new Set<string>();
        const criteria: GradingCriterion[] = [];

        for (const c of rawRubric.criteria) {
          if (
            !c ||
            typeof c !== "object" ||
            Array.isArray(c) ||
            typeof c.criterionId !== "string" ||
            !c.criterionId.trim() ||
            typeof c.name !== "string" ||
            !c.name.trim()
          ) {
            return NextResponse.json(
              {
                success: false,
                error: `Mỗi tiêu chí trong Barem '${rubricId}' phải có mã tiêu chí (criterionId) và tên tiêu chí (name) không rỗng.`,
              },
              { status: 400 }
            );
          }

          const criterionId = c.criterionId.trim();
          const critKey = criterionId.toUpperCase();
          if (seenCriterionIds.has(critKey)) {
            return NextResponse.json(
              {
                success: false,
                error: `Barem '${rubricId}' có mã tiêu chí '${criterionId}' bị trùng lặp.`,
              },
              { status: 400 }
            );
          }
          seenCriterionIds.add(critKey);

          if (
            typeof c.maxPoints !== "number" ||
            !Number.isFinite(c.maxPoints) ||
            c.maxPoints <= 0
          ) {
            return NextResponse.json(
              {
                success: false,
                error: `Điểm tối đa (maxPoints) của tiêu chí '${criterionId}' trong Barem '${rubricId}' phải là số dương hợp lệ.`,
              },
              { status: 400 }
            );
          }

          const roundedPoints = Math.round(c.maxPoints * 100) / 100;
          if (roundedPoints <= 0) {
            return NextResponse.json(
              {
                success: false,
                error: `Điểm tối đa (maxPoints) của tiêu chí '${criterionId}' quá nhỏ sau khi làm tròn 2 chữ số thập phân.`,
              },
              { status: 400 }
            );
          }

          criteria.push({
            criterionId,
            name: c.name.trim(),
            maxPoints: roundedPoints,
            description: typeof c.description === "string" ? c.description.trim() : "",
            expectedSnippetOrConcept:
              typeof c.expectedSnippetOrConcept === "string"
                ? c.expectedSnippetOrConcept.trim()
                : "",
          });
        }

        // Deterministic total score computed in TypeScript (must match 100-point LMS grading scale)
        const maxTotalScore =
          Math.round(criteria.reduce((sum, c) => sum + c.maxPoints, 0) * 100) / 100;

        if (Math.abs(maxTotalScore - 100) > 0.01) {
          return NextResponse.json(
            {
              success: false,
              error: `Barem '${rubricId}' có tổng điểm tối đa các tiêu chí là ${maxTotalScore}/100, không khớp thang điểm 100 chuẩn của LMS. Vui lòng điều chỉnh tổng điểm các tiêu chí bằng đúng 100 (nếu đang dùng barem cũ thang 10, vui lòng quy đổi nhân 10 sang thang 100).`,
            },
            { status: 400 }
          );
        }

        normalizedRubrics.push({
          rubricId,
          courseCode,
          sessionNumber,
          ...(lessonKind ? { lessonKind } : {}),
          assignmentTitle,
          assignmentPrompt,
          maxTotalScore,
          criteria,
        });
      }

      const currRubricsRev = computeConfigSectionRevision(getGradingRubrics());
      const rubricsTokenCheck = matchesExpectedToken(body, "rubrics", currRubricsRev);
      if (rubricsTokenCheck.hasToken && !rubricsTokenCheck.matches) {
        return NextResponse.json(
          {
            success: false,
            conflict: true,
            currentRevision: currRubricsRev,
            currentUpdatedAt: rubricsTokenCheck.currentUpdatedAt,
            error:
              "Phát hiện xung đột cập nhật đồng thời (409 Conflict): dữ liệu Barem đã được phiên khác thay đổi. Vui lòng tải lại trước khi lưu.",
          },
          { status: 409 }
        );
      }

      saveGradingRubrics(normalizedRubrics);
      const savedRubrics = getGradingRubrics();
      const rubricsRev = computeConfigSectionRevision(savedRubrics);
      return NextResponse.json({
        success: true,
        message: `Đã lưu thành công ${normalizedRubrics.length} Barem chấm điểm.`,
        rubrics: savedRubrics,
        revision: rubricsRev,
        revisions: { rubrics: rubricsRev },
      });
    }

    if (section === "quickTags") {
      if (!Array.isArray(body.quickTags) || body.quickTags.length === 0) {
        return NextResponse.json(
          {
            success: false,
            error: "Danh sách Quick Tags phải là mảng và có ít nhất 1 nhóm thẻ.",
          },
          { status: 400 }
        );
      }

      const normalizedCategories: QuickTagCategory[] = [];
      const seenCategories = new Set<string>();

      for (const cat of body.quickTags) {
        if (
          !cat ||
          typeof cat !== "object" ||
          Array.isArray(cat) ||
          typeof cat.category !== "string" ||
          !cat.category.trim() ||
          typeof cat.categoryName !== "string" ||
          !cat.categoryName.trim() ||
          !Array.isArray(cat.tags) ||
          cat.tags.length === 0
        ) {
          return NextResponse.json(
            {
              success: false,
              error: "Mỗi nhóm Quick Tags phải có mã nhóm (category), tên nhóm (categoryName) và mảng thẻ (tags) không rỗng.",
            },
            { status: 400 }
          );
        }

        const category = cat.category.trim();
        const categoryKey = category.toLowerCase();
        if (seenCategories.has(categoryKey)) {
          return NextResponse.json(
            {
              success: false,
              error: `Nhóm Quick Tags '${category}' bị trùng lặp.`,
            },
            { status: 400 }
          );
        }
        seenCategories.add(categoryKey);

        const seenTagIds = new Set<string>();
        const tags: QuickTag[] = [];
        for (const t of cat.tags) {
          if (
            !t ||
            typeof t !== "object" ||
            Array.isArray(t) ||
            typeof t.id !== "string" ||
            !t.id.trim() ||
            typeof t.label !== "string" ||
            !t.label.trim()
          ) {
            return NextResponse.json(
              {
                success: false,
                error: `Mỗi thẻ trong nhóm '${category}' phải có mã (id) và nhãn hiển thị (label) không rỗng.`,
              },
              { status: 400 }
            );
          }

          const tagId = t.id.trim();
          const tagKey = tagId.toLowerCase();
          if (seenTagIds.has(tagKey)) {
            return NextResponse.json(
              {
                success: false,
                error: `Mã thẻ Quick Tag '${tagId}' bị trùng lặp.`,
              },
              { status: 400 }
            );
          }
          seenTagIds.add(tagKey);

          const tagObj: QuickTag = {
            id: tagId,
            label: t.label.trim(),
            sentiment:
              t.sentiment === "positive" || t.sentiment === "constructive"
                ? t.sentiment
                : "neutral",
            hint: typeof t.hint === "string" ? t.hint.trim() : "",
          };
          if (typeof t.role === "string" && t.role.trim()) {
            tagObj.role = t.role.trim();
          }
          tags.push(tagObj);
        }

        const catObj: QuickTagCategory = {
          category,
          categoryName: cat.categoryName.trim(),
          tags,
        };
        if (typeof cat.track === "string" && cat.track.trim()) {
          catObj.track = cat.track.trim();
        }
        normalizedCategories.push(catObj);
      }

      const currTagsRev = computeConfigSectionRevision(getQuickTags());
      const tagsTokenCheck = matchesExpectedToken(body, "quickTags", currTagsRev);
      if (tagsTokenCheck.hasToken && !tagsTokenCheck.matches) {
        return NextResponse.json(
          {
            success: false,
            conflict: true,
            currentRevision: currTagsRev,
            currentUpdatedAt: tagsTokenCheck.currentUpdatedAt,
            error:
              "Phát hiện xung đột cập nhật đồng thời (409 Conflict): dữ liệu Quick Tags đã được phiên khác thay đổi. Vui lòng tải lại trước khi lưu.",
          },
          { status: 409 }
        );
      }

      saveQuickTags(normalizedCategories);
      const savedQuickTags = getQuickTags();
      const quickTagsRev = computeConfigSectionRevision(savedQuickTags);
      return NextResponse.json({
        success: true,
        message: `Đã lưu thành công ${normalizedCategories.length} nhóm thẻ Quick Tags.`,
        quickTags: savedQuickTags,
        revision: quickTagsRev,
        revisions: { quickTags: quickTagsRev },
      });
    }

    if (section === "zaloTemplates") {
      if (!Array.isArray(body.zaloTemplates) || body.zaloTemplates.length === 0) {
        return NextResponse.json(
          {
            success: false,
            error: "Danh sách Mẫu Zalo phải là mảng và có ít nhất 1 mẫu thông báo.",
          },
          { status: 400 }
        );
      }

      const normalizedTemplates: ZaloTemplate[] = [];
      const seenTemplateIds = new Set<string>();

      for (const tpl of body.zaloTemplates) {
        if (
          !tpl ||
          typeof tpl !== "object" ||
          Array.isArray(tpl) ||
          typeof tpl.id !== "string" ||
          !tpl.id.trim() ||
          typeof tpl.name !== "string" ||
          !tpl.name.trim() ||
          typeof tpl.template !== "string" ||
          !tpl.template.trim()
        ) {
          return NextResponse.json(
            {
              success: false,
              error: "Mỗi mẫu thông báo Zalo bắt buộc phải có id, tên mẫu (name) và nội dung (template) không rỗng.",
            },
            { status: 400 }
          );
        }

        const id = tpl.id.trim();
        const idKey = id.toLowerCase();
        if (seenTemplateIds.has(idKey)) {
          return NextResponse.json(
            {
              success: false,
              error: `Mã mẫu Zalo '${id}' bị trùng lặp.`,
            },
            { status: 400 }
          );
        }
        seenTemplateIds.add(idKey);

        normalizedTemplates.push({
          id,
          name: tpl.name.trim(),
          template: tpl.template.trim(),
        });
      }

      const currZaloRev = computeConfigSectionRevision(getZaloTemplates());
      const zaloTokenCheck = matchesExpectedToken(body, "zaloTemplates", currZaloRev);
      if (zaloTokenCheck.hasToken && !zaloTokenCheck.matches) {
        return NextResponse.json(
          {
            success: false,
            conflict: true,
            currentRevision: currZaloRev,
            currentUpdatedAt: zaloTokenCheck.currentUpdatedAt,
            error:
              "Phát hiện xung đột cập nhật đồng thời (409 Conflict): dữ liệu Mẫu Zalo đã được phiên khác thay đổi. Vui lòng tải lại trước khi lưu.",
          },
          { status: 409 }
        );
      }

      saveZaloTemplates(normalizedTemplates);
      const savedZaloTemplates = getZaloTemplates();
      const zaloRev = computeConfigSectionRevision(savedZaloTemplates);
      return NextResponse.json({
        success: true,
        message: `Đã lưu thành công ${normalizedTemplates.length} mẫu thông báo Zalo.`,
        zaloTemplates: savedZaloTemplates,
        revision: zaloRev,
        revisions: { zaloTemplates: zaloRev },
      });
    }

    if (section === "classSyllabusOverrides") {
      const currentOverrides = getClassSyllabusOverrides();
      const currOverridesRev = computeConfigSectionRevision(currentOverrides);
      const overridesTokenCheck = matchesExpectedToken(
        body,
        "classSyllabusOverrides",
        currOverridesRev
      );
      if (overridesTokenCheck.hasToken && !overridesTokenCheck.matches) {
        return NextResponse.json(
          {
            success: false,
            conflict: true,
            currentRevision: currOverridesRev,
            currentUpdatedAt: overridesTokenCheck.currentUpdatedAt,
            error:
              "Phát hiện xung đột cập nhật đồng thời (409 Conflict): ánh xạ giáo trình theo lớp đã được phiên khác thay đổi. Vui lòng tải lại trước khi lưu.",
          },
          { status: 409 }
        );
      }

      const knownCourses = getCoursesSyllabus();
      const knownCourseByCode = new Map<string, CourseSyllabus>(
        knownCourses.map((c) => [String(c.courseCode || "").trim().toUpperCase(), c])
      );
      const isSafeClassKey = (raw: string): boolean =>
        /^[A-Z0-9][A-Z0-9_-]{1,63}$/.test(raw);

      let nextOverrides: Record<string, string>;

      if (body.classSyllabusOverrides !== undefined) {
        if (
          !body.classSyllabusOverrides ||
          typeof body.classSyllabusOverrides !== "object" ||
          Array.isArray(body.classSyllabusOverrides)
        ) {
          return NextResponse.json(
            {
              success: false,
              error:
                "Danh sách ánh xạ giáo trình theo lớp (classSyllabusOverrides) phải là đối tượng JSON { classCode: courseCode }.",
            },
            { status: 400 }
          );
        }
        nextOverrides = {};
        for (const [rawCls, rawCrs] of Object.entries(
          body.classSyllabusOverrides as Record<string, unknown>
        )) {
          if (typeof rawCrs !== "string") {
            return NextResponse.json(
              {
                success: false,
                error: `Mã giáo trình ánh xạ cho lớp '${rawCls}' phải là chuỗi ký tự hợp lệ.`,
              },
              { status: 400 }
            );
          }
          const cls = rawCls.trim().toUpperCase();
          const crs = rawCrs.trim().toUpperCase();
          if (!isSafeClassKey(cls)) {
            return NextResponse.json(
              {
                success: false,
                error: `Mã lớp '${rawCls}' không hợp lệ để lưu ánh xạ giáo trình.`,
              },
              { status: 400 }
            );
          }
          if (!crs) continue;
          const targetCourse = knownCourseByCode.get(crs);
          if (!targetCourse) {
            return NextResponse.json(
              {
                success: false,
                error: `Mã giáo trình '${crs}' cho lớp '${cls}' không tồn tại trong courses_syllabus.json.`,
              },
              { status: 400 }
            );
          }
          if (
            isLegoRoboticsClassCodePure(cls) &&
            !isLegoRoboticsClassCodePure(targetCourse.courseCode, targetCourse.platform)
          ) {
            return NextResponse.json(
              {
                success: false,
                error: `Lớp LEGO '${cls}' chỉ có thể ánh xạ sang giáo trình LEGO Robotics 4+ (không thể gán sang '${crs}').`,
              },
              { status: 400 }
            );
          }
          nextOverrides[cls] = crs;
        }
      } else if (typeof body.classCode === "string" && body.classCode.trim()) {
        const cls = body.classCode.trim().toUpperCase();
        if (!isSafeClassKey(cls)) {
          return NextResponse.json(
            {
              success: false,
              error: `Mã lớp '${body.classCode}' không hợp lệ.`,
            },
            { status: 400 }
          );
        }
        nextOverrides = { ...currentOverrides };
        if (body.courseCode === null || body.courseCode === "") {
          delete nextOverrides[cls];
        } else if (typeof body.courseCode === "string") {
          const crs = body.courseCode.trim().toUpperCase();
          const targetCourse = knownCourseByCode.get(crs);
          if (!targetCourse) {
            return NextResponse.json(
              {
                success: false,
                error: `Mã giáo trình '${crs}' không tồn tại trong courses_syllabus.json.`,
              },
              { status: 400 }
            );
          }
          if (
            isLegoRoboticsClassCodePure(cls) &&
            !isLegoRoboticsClassCodePure(targetCourse.courseCode, targetCourse.platform)
          ) {
            return NextResponse.json(
              {
                success: false,
                error: `Lớp LEGO '${cls}' chỉ có thể ánh xạ sang giáo trình LEGO Robotics 4+ (không thể gán sang '${crs}').`,
              },
              { status: 400 }
            );
          }
          nextOverrides[cls] = crs;
        } else {
          return NextResponse.json(
            {
              success: false,
              error: "Mã giáo trình (courseCode) phải là chuỗi mã khóa học hoặc null để gỡ ánh xạ.",
            },
            { status: 400 }
          );
        }
      } else {
        return NextResponse.json(
          {
            success: false,
            error:
              "Thiếu classSyllabusOverrides hoặc cặp (classCode, courseCode) để cập nhật ánh xạ giáo trình.",
          },
          { status: 400 }
        );
      }

      saveClassSyllabusOverrides(nextOverrides);
      const savedOverrides = getClassSyllabusOverrides();
      const newOverridesRev = computeConfigSectionRevision(savedOverrides);
      return NextResponse.json({
        success: true,
        message: `Đã lưu ánh xạ giáo trình theo lớp (${Object.keys(savedOverrides).length} lớp).`,
        classSyllabusOverrides: savedOverrides,
        revision: newOverridesRev,
        revisions: { classSyllabusOverrides: newOverridesRev },
      });
    }

    return NextResponse.json(
      {
        success: false,
        error: `Phân mục cấu hình không hợp lệ ('${section}'). Cho phép: courses, rubrics, quickTags, zaloTemplates, classSyllabusOverrides.`,
      },
      { status: 400 }
    );
  } catch (err) {
    if (err instanceof ConfigFileCorruptError) {
      return NextResponse.json(
        {
          success: false,
          code: "CONFIG_FILE_CORRUPT",
          fileName: err.fileName,
          error: sanitizeErrorMessage(err),
        },
        { status: 500 }
      );
    }
    return NextResponse.json(
      {
        success: false,
        error: sanitizeErrorMessage(err),
      },
      { status: 500 }
    );
  }
}
