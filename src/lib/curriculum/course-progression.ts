/**
 * MINDX AUTOMATION BOT — ISOMORPHIC COURSE PROGRESSION & SYLLABUS RESOLUTION (v3.9.75)
 *
 * Strictly pure TypeScript (ZERO server / fs / DB / Gemini imports) so both Server routes
 * and Next.js Client Components (`zalo-summary.ts`, `Session14Panel.tsx`, `syllabus-config`,
 * `session-comments`) can import it safely across the Server/Client boundary.
 */

import {
  isLegoRoboticsClassCodePure,
  isRoboticsClassCodePure,
} from "../checkpoint/competency-specs";

export type CurriculumTrack = "coding" | "robotics_vex" | "robotics_lego";
export type SyllabusContentStatus = "VERIFIED" | "PENDING_VERIFICATION";

export interface CourseProgressionEntry {
  courseCode: string;
  track: CurriculumTrack;
  currentCourseLabel: string;
  /** Exact approved next course code, or `null` when terminal / no single approved next level */
  nextCourseCode: string | null;
  /** Approved next-level course label when `nextCourseCode` is non-null, else `null` */
  nextCourseLabel: string | null;
  /** General future-direction wording used for Session 14 AI letter on terminal courses */
  futureDirectionLabel: string;
  domainKeywords: string;
}

export interface ApprovedCourseProgression {
  courseCode: string;
  track: CurriculumTrack;
  currentCourseLabel: string;
  nextCourseCode: string;
  nextCourseLabel: string;
  domainKeywords: string;
}

export const COURSE_PROGRESSION: Readonly<Record<string, CourseProgressionEntry>> = {
  // === Coding: Web Developer ===
  JSB: {
    courseCode: "JSB",
    track: "coding",
    currentCourseLabel: "Lập trình Web cơ bản (Web Developer - Basic / JSB)",
    nextCourseCode: "JSA",
    nextCourseLabel: "khóa học Lập trình Web nâng cao (JSA)",
    futureDirectionLabel: "khóa học Lập trình Web nâng cao (JSA)",
    domainKeywords: "HTML, CSS, Flexbox và JavaScript cơ bản",
  },
  JSA: {
    courseCode: "JSA",
    track: "coding",
    currentCourseLabel: "Lập trình Web nâng cao (Web Developer - Advanced / JSA)",
    nextCourseCode: "JSI",
    nextCourseLabel: "khóa học Lập trình Web chuyên sâu (JSI)",
    futureDirectionLabel: "khóa học Lập trình Web chuyên sâu (JSI)",
    domainKeywords: "JavaScript nâng cao, xử lý dữ liệu API và xây dựng ứng dụng Web tương tác",
  },
  JSI: {
    courseCode: "JSI",
    track: "coding",
    currentCourseLabel: "Lập trình Web chuyên sâu (Web Developer - Intensive / JSI)",
    nextCourseCode: null,
    nextCourseLabel: null,
    futureDirectionLabel:
      "các khóa học phát triển phần mềm và dự án công nghệ chuyên sâu tiếp theo",
    domainKeywords:
      "kiến trúc ứng dụng Web toàn diện, cơ sở dữ liệu và triển khai sản phẩm thực tế",
  },

  // === Coding: App Producer (Python) ===
  PTB: {
    courseCode: "PTB",
    track: "coding",
    currentCourseLabel: "Lập trình Ứng dụng cơ bản (App Producer - Basic / PTB)",
    nextCourseCode: "PTA",
    nextCourseLabel: "khóa học Lập trình Ứng dụng nâng cao (PTA)",
    futureDirectionLabel: "khóa học Lập trình Ứng dụng nâng cao (PTA)",
    domainKeywords: "ngôn ngữ Python và xây dựng giao diện ứng dụng",
  },
  PTA: {
    courseCode: "PTA",
    track: "coding",
    currentCourseLabel: "Lập trình Ứng dụng nâng cao (App Producer - Advanced / PTA)",
    nextCourseCode: "PTI",
    nextCourseLabel: "khóa học Lập trình Ứng dụng chuyên sâu (PTI)",
    futureDirectionLabel: "khóa học Lập trình Ứng dụng chuyên sâu (PTI)",
    domainKeywords: "lập trình hướng đối tượng Python, giao diện PyQt6 và xử lý sự kiện",
  },
  PTI: {
    courseCode: "PTI",
    track: "coding",
    currentCourseLabel: "Lập trình Ứng dụng chuyên sâu (App Producer - Intensive / PTI)",
    nextCourseCode: null,
    nextCourseLabel: null,
    futureDirectionLabel:
      "các khóa học Khoa học Máy tính hoặc Phát triển Web nâng cao tiếp theo",
    domainKeywords: "kiến trúc ứng dụng Python hoàn chỉnh và quản lý dữ liệu",
  },

  // === Coding: Scratch Creator ===
  SB: {
    courseCode: "SB",
    track: "coding",
    currentCourseLabel: "Lập trình Sáng tạo cơ bản (Scratch Creator - Basic / SB)",
    nextCourseCode: "SA",
    nextCourseLabel: "khóa học Lập trình Sáng tạo nâng cao (SA)",
    futureDirectionLabel: "khóa học Lập trình Sáng tạo nâng cao (SA)",
    domainKeywords: "tư duy khối lệnh, kịch bản nhân vật và sự kiện tương tác",
  },
  SA: {
    courseCode: "SA",
    track: "coding",
    currentCourseLabel: "Lập trình Sáng tạo nâng cao (Scratch Creator - Advanced / SA)",
    nextCourseCode: "SI",
    nextCourseLabel: "khóa học Lập trình Sáng tạo chuyên sâu (SI)",
    futureDirectionLabel: "khóa học Lập trình Sáng tạo chuyên sâu (SI)",
    domainKeywords: "biến số, điều kiện, vòng lặp và thiết kế trò chơi đa màn",
  },
  SI: {
    courseCode: "SI",
    track: "coding",
    currentCourseLabel: "Lập trình Sáng tạo chuyên sâu (Scratch Creator - Intensive / SI)",
    nextCourseCode: null,
    nextCourseLabel: null,
    futureDirectionLabel:
      "lộ trình Lập trình Game (Game Maker) hoặc Khoa học Máy tính tiếp theo",
    domainKeywords: "thuật toán điều khiển nhân vật và hoàn thiện sản phẩm sáng tạo",
  },

  // === Coding: Game Creator (GameMaker) ===
  GB: {
    courseCode: "GB",
    track: "coding",
    currentCourseLabel: "Lập trình Game cơ bản (Game Maker - Basic / GB)",
    nextCourseCode: "GA",
    nextCourseLabel: "khóa học Lập trình Game nâng cao (GA)",
    futureDirectionLabel: "khóa học Lập trình Game nâng cao (GA)",
    domainKeywords: "thiết kế nhân vật, cảnh chơi (room), va chạm và sự kiện trong Game",
  },
  GA: {
    courseCode: "GA",
    track: "coding",
    currentCourseLabel: "Lập trình Game nâng cao (Game Maker - Advanced / GA)",
    nextCourseCode: "GI",
    nextCourseLabel: "khóa học Lập trình Game chuyên sâu (GI)",
    futureDirectionLabel: "khóa học Lập trình Game chuyên sâu (GI)",
    domainKeywords: "logic điều khiển nâng cao, hệ thống điểm số và kịch bản màn chơi",
  },
  GI: {
    courseCode: "GI",
    track: "coding",
    currentCourseLabel: "Lập trình Game chuyên sâu (Game Maker - Intensive / GI)",
    nextCourseCode: null,
    nextCourseLabel: null,
    futureDirectionLabel:
      "lộ trình Lập trình Ứng dụng Python (PTB) hoặc Web (JSB) tiếp theo",
    domainKeywords: "xây dựng cơ chế gameplay hoàn chỉnh và tối ưu trải nghiệm người chơi",
  },

  // === Coding: Computer Scientist ===
  CSB: {
    courseCode: "CSB",
    track: "coding",
    currentCourseLabel: "Khoa học Máy tính cơ bản (Computer Scientist - Basic / CSB)",
    nextCourseCode: "CSA",
    nextCourseLabel: "khóa học Khoa học Máy tính nâng cao (CSA)",
    futureDirectionLabel: "khóa học Khoa học Máy tính nâng cao (CSA)",
    domainKeywords: "tư duy thuật toán, cấu trúc điều khiển và lập trình Python",
  },
  CSA: {
    courseCode: "CSA",
    track: "coding",
    currentCourseLabel: "Khoa học Máy tính nâng cao (Computer Scientist - Advanced / CSA)",
    nextCourseCode: "CSI",
    nextCourseLabel: "khóa học Khoa học Máy tính chuyên sâu (CSI)",
    futureDirectionLabel: "khóa học Khoa học Máy tính chuyên sâu (CSI)",
    domainKeywords:
      "cấu trúc dữ liệu, phân tích dữ liệu, trực quan hóa và giải quyết bài toán",
  },
  CSI: {
    courseCode: "CSI",
    track: "coding",
    currentCourseLabel: "Khoa học Máy tính chuyên sâu (Computer Scientist - Intensive / CSI)",
    nextCourseCode: null,
    nextCourseLabel: null,
    futureDirectionLabel:
      "các khóa học Công nghệ và Dự án AI/Phần mềm nâng cao tiếp theo",
    domainKeywords:
      "thuật toán nâng cao, mô hình học máy / xử lý dữ liệu và phát triển dự án hoàn chỉnh",
  },

  // === Robotics LEGO 4+: ROB4B -> ROB4A -> ROB4I -> PREB ===
  ROB4B: {
    courseCode: "ROB4B",
    track: "robotics_lego",
    currentCourseLabel: "Robotics 4+ cơ bản (LEGO Robotics 4+ - Basic / ROB4B)",
    nextCourseCode: "ROB4A",
    nextCourseLabel: "khóa học Robotics 4+ nâng cao (ROB4A)",
    futureDirectionLabel: "khóa học Robotics 4+ nâng cao (ROB4A)",
    domainKeywords: "lắp ráp mô hình LEGO, nhận biết cảm biến và tư duy điều khiển cơ bản",
  },
  ROB4A: {
    courseCode: "ROB4A",
    track: "robotics_lego",
    currentCourseLabel: "Robotics 4+ nâng cao (LEGO Robotics 4+ - Advanced / ROB4A)",
    nextCourseCode: "ROB4I",
    nextCourseLabel: "khóa học Robotics 4+ chuyên sâu (ROB4I)",
    futureDirectionLabel: "khóa học Robotics 4+ chuyên sâu (ROB4I)",
    domainKeywords: "lắp ráp cơ cấu chuyển động LEGO, tư duy tuần tự và lập trình trực quan",
  },
  ROB4I: {
    courseCode: "ROB4I",
    track: "robotics_lego",
    currentCourseLabel: "Robotics 4+ chuyên sâu (LEGO Robotics 4+ - Intensive / ROB4I)",
    nextCourseCode: "PREB",
    nextCourseLabel: "khóa học Robotics Tiền cơ bản (PreB - VEX GO)",
    futureDirectionLabel: "khóa học Robotics Tiền cơ bản (PreB - VEX GO)",
    domainKeywords: "hoàn thiện mô hình sáng tạo LEGO, phối hợp cảm biến và thuyết trình dự án",
  },

  // === Robotics VEX: PREB -> PREA -> PREI -> ARMB -> ARMA -> ARMI -> SEMIB -> SEMIA -> SEMII ===
  PREB: {
    courseCode: "PREB",
    track: "robotics_vex",
    currentCourseLabel: "Robotics Tiền cơ bản (PreB - VEX GO)",
    nextCourseCode: "PREA",
    nextCourseLabel: "khóa học Robotics Tiền nâng cao (PreA - VEX GO)",
    futureDirectionLabel: "khóa học Robotics Tiền nâng cao (PreA - VEX GO)",
    domainKeywords: "lắp ráp cơ khí VEX GO, điều khiển chuyển động và lập trình khối lệnh cơ bản",
  },
  PREA: {
    courseCode: "PREA",
    track: "robotics_vex",
    currentCourseLabel: "Robotics Tiền nâng cao (PreA - VEX GO)",
    nextCourseCode: "PREI",
    nextCourseLabel: "khóa học Robotics Tiền chuyên sâu (PreI - VEX GO)",
    futureDirectionLabel: "khóa học Robotics Tiền chuyên sâu (PreI - VEX GO)",
    domainKeywords: "cảm biến, cấu trúc cơ khí nâng cao và lập trình điều khiển VEX GO",
  },
  PREI: {
    courseCode: "PREI",
    track: "robotics_vex",
    currentCourseLabel: "Robotics Tiền chuyên sâu (PreI - VEX GO)",
    nextCourseCode: "ARMB",
    nextCourseLabel: "khóa học Robotics Arm cơ bản (ARMB)",
    futureDirectionLabel: "khóa học Robotics Arm cơ bản (ARMB)",
    domainKeywords:
      "thiết kế cơ cấu robot hoàn chỉnh, kết hợp cảm biến và giải quyết thử thách VEX GO",
  },
  ARMB: {
    courseCode: "ARMB",
    track: "robotics_vex",
    currentCourseLabel: "Robotics Arm cơ bản (ARMB)",
    nextCourseCode: "ARMA",
    nextCourseLabel: "khóa học Robotics Arm nâng cao (ARMA)",
    futureDirectionLabel: "khóa học Robotics Arm nâng cao (ARMA)",
    domainKeywords: "lắp ráp robot cơ bản, lập trình điều khiển động cơ và cảm biến",
  },
  ARMA: {
    courseCode: "ARMA",
    track: "robotics_vex",
    currentCourseLabel: "Robotics Arm nâng cao (ARMA)",
    nextCourseCode: "ARMI",
    nextCourseLabel: "khóa học Robotics Arm chuyên sâu (ARMI)",
    futureDirectionLabel: "khóa học Robotics Arm chuyên sâu (ARMI)",
    domainKeywords: "cơ cấu truyền động nâng cao, điều kiện và vòng lặp điều khiển robot",
  },
  ARMI: {
    courseCode: "ARMI",
    track: "robotics_vex",
    currentCourseLabel: "Robotics Arm chuyên sâu (ARMI)",
    nextCourseCode: "SEMIB",
    nextCourseLabel: "khóa học Semi Robotics cơ bản (SEMIB - VEX IQ)",
    futureDirectionLabel: "khóa học Semi Robotics cơ bản (SEMIB - VEX IQ)",
    domainKeywords:
      "tích hợp đa cảm biến, thuật toán điều khiển tự hành và hoàn thiện dự án robot",
  },
  SEMIB: {
    courseCode: "SEMIB",
    track: "robotics_vex",
    currentCourseLabel: "Semi Robotics cơ bản (SEMIB - VEX IQ)",
    nextCourseCode: "SEMIA",
    nextCourseLabel: "khóa học Semi Robotics nâng cao (SEMIA - VEX IQ)",
    futureDirectionLabel: "khóa học Semi Robotics nâng cao (SEMIA - VEX IQ)",
    domainKeywords: "nền tảng cơ khí VEX IQ, động cơ thông minh và lập trình điều khiển",
  },
  SEMIA: {
    courseCode: "SEMIA",
    track: "robotics_vex",
    currentCourseLabel: "Semi Robotics nâng cao (SEMIA - VEX IQ)",
    nextCourseCode: "SEMII",
    nextCourseLabel: "khóa học Semi Robotics chuyên sâu (SEMII - VEX IQ)",
    futureDirectionLabel: "khóa học Semi Robotics chuyên sâu (SEMII - VEX IQ)",
    domainKeywords:
      "tương tác hệ thống cảm biến VEX IQ, thuật toán điều khiển và tối ưu cơ cấu",
  },
  SEMII: {
    courseCode: "SEMII",
    track: "robotics_vex",
    currentCourseLabel: "Semi Robotics chuyên sâu (SEMII - VEX IQ)",
    nextCourseCode: null,
    nextCourseLabel: null,
    futureDirectionLabel:
      "các chương trình Robotics và Kỹ thuật Công nghệ chuyên sâu tiếp theo tại MindX",
    domainKeywords:
      "thiết kế cơ chế robot phức hợp, tối ưu thuật toán tự hành và hoàn thiện dự án cuối khóa",
  },
};

const KNOWN_COURSE_CODES_SORTED = Object.keys(COURSE_PROGRESSION).sort(
  (a, b) => b.length - a.length
);

/**
 * Pure token matcher comparing a class code (e.g. `VT-KIND-ROB4B04`, `VT-C4K-PTA01`)
 * against a syllabus `courseCode` (e.g. `ROB4B`, `PTA`).
 * Never maps LEGO classes onto non-LEGO courses and never guesses level for ambiguous LEGO codes.
 */
export function doesClassCodeMatchCourseCodePure(
  classCode: string,
  courseCode: string
): boolean {
  const cleanClass = String(classCode || "").trim().toUpperCase();
  const cleanCourse = String(courseCode || "").trim().toUpperCase();
  if (!cleanClass || !cleanCourse) return false;
  if (isLegoRoboticsClassCodePure(cleanClass) && !isLegoRoboticsClassCodePure(cleanCourse)) {
    return false;
  }
  if (cleanClass === cleanCourse) return true;

  const escapedCourse = cleanCourse.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const exactTokenOrNumberedRegex = new RegExp(`^${escapedCourse}(?:$|\\d+$)`);
  const segments = cleanClass.split(/[^A-Z0-9]+/).filter(Boolean);
  return segments.some((seg) => exactTokenOrNumberedRegex.test(seg));
}

/**
 * Detects an exact known MindX course code from a class code or course code string.
 * Returns `null` when ambiguous (e.g. `VT-KIRO01`, `VT-ROB01`) or unknown.
 */
export function detectKnownCourseCodeFromClassId(
  classCodeOrCourseCode?: string | null
): string | null {
  const clean = String(classCodeOrCourseCode || "").trim().toUpperCase();
  if (!clean) return null;
  if (COURSE_PROGRESSION[clean]) return clean;
  for (const code of KNOWN_COURSE_CODES_SORTED) {
    if (doesClassCodeMatchCourseCodePure(clean, code)) {
      return code;
    }
  }
  return null;
}

/**
 * Resolves the approved next-level progression for a class/course code.
 * Returns `null` whenever a course is terminal (`JSI`, `PTI`, `SI`, `GI`, `CSI`, `SEMII`),
 * ambiguous (`VT-KIRO01`), or unknown — NEVER invents an unapproved next course.
 */
export function resolveCourseProgression(
  classCodeOrCourseCode?: string | null
): ApprovedCourseProgression | null {
  const code = detectKnownCourseCodeFromClassId(classCodeOrCourseCode);
  if (!code) return null;
  const entry = COURSE_PROGRESSION[code];
  if (!entry || !entry.nextCourseCode || !entry.nextCourseLabel) {
    return null;
  }
  return {
    courseCode: entry.courseCode,
    track: entry.track,
    currentCourseLabel: entry.currentCourseLabel,
    nextCourseCode: entry.nextCourseCode,
    nextCourseLabel: entry.nextCourseLabel,
    domainKeywords: entry.domainKeywords,
  };
}

/**
 * Returns Session 14 AI letter course context (current label, next direction, domain keywords),
 * preserving exact labels for all Coding tracks and adding verified Robotics/LEGO tracks.
 */
export function getCourseInfoForSession14(classId: string): {
  currentCourseLabel: string;
  nextCourseLabel: string;
  domainKeywords: string;
} {
  const code = detectKnownCourseCodeFromClassId(classId);
  if (code && COURSE_PROGRESSION[code]) {
    const entry = COURSE_PROGRESSION[code];
    return {
      currentCourseLabel: entry.currentCourseLabel,
      nextCourseLabel: entry.nextCourseLabel || entry.futureDirectionLabel,
      domainKeywords: entry.domainKeywords,
    };
  }
  return {
    currentCourseLabel: `khóa học Lập trình & Công nghệ (${classId})`,
    nextCourseLabel: "khóa học nâng cao tiếp theo tại MindX",
    domainKeywords: "kiến thức lập trình, tư duy thuật toán và xây dựng sản phẩm thực tế",
  };
}

/**
 * Classifies a courseCode or classCode into 3 UI tracks: `coding`, `robotics_vex`, `robotics_lego`.
 */
export function classifyCurriculumTrack(
  courseCodeOrClassCode?: string | null,
  platformOrName?: string | null
): CurriculumTrack {
  const code = String(courseCodeOrClassCode || "").trim().toUpperCase();
  const extra = String(platformOrName || "").trim();
  if (isLegoRoboticsClassCodePure(code, extra)) {
    return "robotics_lego";
  }
  if (isRoboticsClassCodePure(code) || /vex|robotics/i.test(extra)) {
    return "robotics_vex";
  }
  return "coding";
}

// =========================================================================
// ISOMORPHIC SYLLABUS VERIFICATION & 3-LAYER CLASS RESOLUTION HELPERS
// =========================================================================

export interface SyllabusSessionLike {
  sessionNumber: number;
  topic?: string;
  keyKnowledge?: string[];
  homeworkBrief?: string;
  contentStatus?: SyllabusContentStatus | string;
}

export interface SyllabusCourseLike {
  courseCode: string;
  courseName?: string;
  platform?: string;
  contentStatus?: SyllabusContentStatus | string;
  sessions?: SyllabusSessionLike[];
}

/**
 * Returns true if either the course or the specific session is marked `PENDING_VERIFICATION`.
 * Safe to call with partial/undefined inputs.
 */
export function isSyllabusContentPendingVerification(
  course?: Pick<SyllabusCourseLike, "contentStatus"> | null,
  session?: Pick<SyllabusSessionLike, "contentStatus"> | null
): boolean {
  const courseStatus = String(course?.contentStatus || "")
    .trim()
    .toUpperCase();
  const sessionStatus = String(session?.contentStatus || "")
    .trim()
    .toUpperCase();
  return (
    courseStatus === "PENDING_VERIFICATION" || sessionStatus === "PENDING_VERIFICATION"
  );
}

export type CourseSyllabusResolutionStatus = "MATCHED" | "NEEDS_SELECTION" | "UNMATCHED";

export interface CourseSyllabusResolution<
  TCourse extends SyllabusCourseLike = SyllabusCourseLike,
> {
  status: CourseSyllabusResolutionStatus;
  classCode: string;
  isLego: boolean;
  isRobotics: boolean;
  course: TCourse | null;
  matchedBy: "override" | "class_code" | "none";
  candidateCourseCodes: string[];
  reason?: string;
}

/**
 * 3-layer decoupled class-to-syllabus resolver:
 * (a) Detects LEGO (`isLego`) vs Robotics (`isRobotics`) strictly via `isLegoRoboticsClassCodePure`.
 * (b) Applies explicit per-class manual override if configured & valid.
 * (c) Matches exact course token; if `isLego === true` and class code lacks a specific level
 *     (e.g. `VT-KIRO01`, `VT-KIND-ROB401`), returns `NEEDS_SELECTION` — NEVER guesses level!
 */
export function resolveCourseSyllabusForClass<TCourse extends SyllabusCourseLike>(
  classCode: string | null | undefined,
  syllabusList: readonly TCourse[] | null | undefined,
  classOverrides?: Readonly<Record<string, string>> | null
): CourseSyllabusResolution<TCourse> {
  const cleanClass = String(classCode || "").trim().toUpperCase();
  const list = Array.isArray(syllabusList) ? syllabusList : [];
  if (!cleanClass) {
    return {
      status: "UNMATCHED",
      classCode: "",
      isLego: false,
      isRobotics: false,
      course: null,
      matchedBy: "none",
      candidateCourseCodes: [],
    };
  }

  const isLego = isLegoRoboticsClassCodePure(cleanClass);
  const isRobotics = isRoboticsClassCodePure(cleanClass);

  const normalizedOverrides = new Map<string, string>();
  if (classOverrides && typeof classOverrides === "object") {
    for (const [k, v] of Object.entries(classOverrides)) {
      const nk = String(k || "").trim().toUpperCase();
      const nv = String(v || "").trim().toUpperCase();
      if (nk && nv) normalizedOverrides.set(nk, nv);
    }
  }

  // Layer 1: Manual per-class syllabus override (respects LEGO track boundary)
  const overrideCode = normalizedOverrides.get(cleanClass);
  if (overrideCode) {
    const overrideCourse = list.find(
      (c) => String(c?.courseCode || "").trim().toUpperCase() === overrideCode
    );
    if (
      overrideCourse &&
      (!isLego ||
        isLegoRoboticsClassCodePure(overrideCourse.courseCode, overrideCourse.platform))
    ) {
      return {
        status: "MATCHED",
        classCode: cleanClass,
        isLego,
        isRobotics,
        course: overrideCourse,
        matchedBy: "override",
        candidateCourseCodes: [],
      };
    }
  }

  // Layer 2: Deterministic courseCode token match (longest courseCode first)
  const sorted = [...list].sort(
    (a, b) =>
      String(b?.courseCode || "").trim().length - String(a?.courseCode || "").trim().length
  );
  const autoMatched = sorted.find((c) => {
    const courseCode = String(c?.courseCode || "").trim().toUpperCase();
    if (!courseCode) return false;
    if (isLego && !isLegoRoboticsClassCodePure(courseCode, c?.platform)) {
      return false;
    }
    return doesClassCodeMatchCourseCodePure(cleanClass, courseCode);
  });

  if (autoMatched) {
    return {
      status: "MATCHED",
      classCode: cleanClass,
      isLego,
      isRobotics,
      course: autoMatched,
      matchedBy: "class_code",
      candidateCourseCodes: [],
    };
  }

  // Layer 3: Ambiguous LEGO class lacking B/A/I level -> NEEDS_SELECTION (never guess!)
  if (isLego) {
    const legoCandidates = list
      .filter((c) => isLegoRoboticsClassCodePure(c?.courseCode, c?.platform))
      .map((c) => String(c.courseCode).trim().toUpperCase())
      .filter(Boolean);
    return {
      status: "NEEDS_SELECTION",
      classCode: cleanClass,
      isLego: true,
      isRobotics: true,
      course: null,
      matchedBy: "none",
      candidateCourseCodes: legoCandidates,
      reason: `Lớp LEGO '${cleanClass}' không ghi rõ cấp độ (${
        legoCandidates.join("/") || "ROB4B/ROB4A/ROB4I"
      }) trong mã lớp. Vui lòng chọn giáo trình thủ công (hệ thống không tự đoán cấp độ).`,
    };
  }

  return {
    status: "UNMATCHED",
    classCode: cleanClass,
    isLego: false,
    isRobotics,
    course: null,
    matchedBy: "none",
    candidateCourseCodes: [],
  };
}

function normalizeSyllabusCompareText(raw: string): string {
  return String(raw || "")
    .normalize("NFC")
    .trim()
    .replace(/^(?:BÀI|BUỔI)\s+\d+\s*[-:–.]\s*/i, "")
    .replace(/\s+/g, " ")
    .toLocaleLowerCase("vi-VN");
}

function stripPendingVerificationMarkerCore(normalizedText: string): string {
  return String(normalizedText || "")
    .replace(/\s*\(\s*chờ\s+xác\s+minh[^)]*\)\s*/giu, " ")
    .replace(/\s+/g, " ")
    .trim();
}

const UNVERIFIED_SYLLABUS_PLACEHOLDER_RE =
  /(?:\(\s*chờ\s+xác\s+minh[^)]*\)|chờ\s+xác\s+minh(?:\s+(?:giáo\s+trình|nội\s+dung))?|^khung\s+buổi\s+\d+\s*[—–-])/iu;

/**
 * Returns true if `raw` carries an unverified syllabus placeholder marker
 * (e.g. `(Chờ xác minh)`, `Chờ xác minh giáo trình/nội dung`, or `Khung buổi N — ...`),
 * regardless of leading `BÀI N:` / `BUỔI N:` prefix or case/whitespace drift.
 */
export function isUnverifiedSyllabusPlaceholderText(raw?: string | null): boolean {
  const norm = normalizeSyllabusCompareText(String(raw || ""));
  if (!norm) return false;
  return UNVERIFIED_SYLLABUS_PLACEHOLDER_RE.test(norm);
}

function doesNormalizedTextMatchUnverifiedFrame(
  incomingNorm: string,
  syllabusNorm: string
): boolean {
  if (!incomingNorm) return false;
  if (UNVERIFIED_SYLLABUS_PLACEHOLDER_RE.test(incomingNorm)) return true;
  if (!syllabusNorm) return false;
  if (incomingNorm === syllabusNorm) return true;
  const incomingCore = stripPendingVerificationMarkerCore(incomingNorm);
  const syllabusCore = stripPendingVerificationMarkerCore(syllabusNorm);
  return Boolean(incomingCore && syllabusCore && incomingCore === syllabusCore);
}

/**
 * Checks whether a topic string matches a `PENDING_VERIFICATION` syllabus session topic
 * (including stripped `(Chờ xác minh)` core, `BÀI N:` prefix, or placeholder markers),
 * also checking candidate `PENDING_VERIFICATION` LEGO courses when `classCode` is `NEEDS_SELECTION`.
 */
export function isTopicFromUnverifiedSyllabus<TCourse extends SyllabusCourseLike>(params: {
  topic?: string | null;
  classCode?: string | null;
  sessionNumber?: number | null;
  syllabusList?: readonly TCourse[] | null;
  classOverrides?: Readonly<Record<string, string>> | null;
}): boolean {
  const incomingNorm = normalizeSyllabusCompareText(String(params.topic || ""));
  if (!incomingNorm) return false;
  if (UNVERIFIED_SYLLABUS_PLACEHOLDER_RE.test(incomingNorm)) return true;

  const list = Array.isArray(params.syllabusList) ? params.syllabusList : [];
  if (list.length === 0 || !params.classCode) return false;

  const resolution = resolveCourseSyllabusForClass(
    params.classCode,
    list,
    params.classOverrides
  );
  const sessNum = Number(params.sessionNumber || 0);
  const coursesToCheck: TCourse[] = [];
  if (resolution.course) {
    coursesToCheck.push(resolution.course);
  } else if (resolution.status === "NEEDS_SELECTION" && resolution.candidateCourseCodes.length > 0) {
    const candSet = new Set(resolution.candidateCourseCodes.map((c) => c.toUpperCase()));
    for (const c of list) {
      if (candSet.has(String(c?.courseCode || "").trim().toUpperCase())) {
        coursesToCheck.push(c);
      }
    }
  }

  for (const course of coursesToCheck) {
    const sessionsArr = Array.isArray(course.sessions) ? course.sessions : [];
    const targetSessions =
      Number.isInteger(sessNum) && sessNum > 0
        ? sessionsArr.filter((s) => Number(s?.sessionNumber) === sessNum)
        : sessionsArr;
    for (const sess of targetSessions) {
      if (!isSyllabusContentPendingVerification(course, sess)) continue;
      const sylTopicNorm = normalizeSyllabusCompareText(sess?.topic || "");
      if (doesNormalizedTextMatchUnverifiedFrame(incomingNorm, sylTopicNorm)) {
        return true;
      }
    }
  }

  return false;
}

export interface UnverifiedSyllabusLeakResult {
  blocked: boolean;
  isPendingVerification: boolean;
  code?: "UNVERIFIED_SYLLABUS_CONTENT_BLOCKED";
  courseCode?: string;
  sessionNumber?: number;
  matchedFields: Array<"topic" | "keyKnowledge" | "homeworkBrief">;
  reason?: string;
}

/**
 * Fail-closed detector checking whether outgoing LMS slot Summary/Homework metadata
 * originates from (or matches) a `PENDING_VERIFICATION` syllabus course/session
 * (including placeholder markers even when `course === null` or candidate LEGO courses in `NEEDS_SELECTION`).
 *
 * Allows genuine manual teacher text or live LMS topics that differ from the unverified
 * syllabus placeholder frame, while blocking any unverified syllabus frame content from
 * silently overwriting LMS slot `summary`/`homework`.
 */
export function detectUnverifiedSyllabusPayloadLeak<TCourse extends SyllabusCourseLike>(params: {
  classCode: string;
  sessionNumber: number;
  topic?: string;
  keyKnowledge?: readonly string[];
  homeworkBrief?: string;
  syllabusList?: readonly TCourse[] | null;
  classOverrides?: Readonly<Record<string, string>> | null;
}): UnverifiedSyllabusLeakResult {
  const list = Array.isArray(params.syllabusList) ? params.syllabusList : [];
  const resolution = resolveCourseSyllabusForClass(
    params.classCode,
    list,
    params.classOverrides
  );
  const sessNum = Number(params.sessionNumber);
  const incomingTopicNorm = normalizeSyllabusCompareText(params.topic || "");
  const incomingKnowledge = Array.isArray(params.keyKnowledge)
    ? params.keyKnowledge.map((k) => normalizeSyllabusCompareText(String(k || ""))).filter(Boolean)
    : [];
  const incomingHwNorm = normalizeSyllabusCompareText(params.homeworkBrief || "");

  // Collect all PENDING_VERIFICATION course/session targets (matched course OR candidate LEGO courses when NEEDS_SELECTION)
  const pendingTargets: Array<{ course: TCourse; sess?: SyllabusSessionLike }> = [];
  if (resolution.course) {
    const matchedSess =
      Number.isInteger(sessNum) && sessNum > 0 && Array.isArray(resolution.course.sessions)
        ? resolution.course.sessions.find((s: SyllabusSessionLike) => Number(s?.sessionNumber) === sessNum)
        : undefined;
    if (isSyllabusContentPendingVerification(resolution.course, matchedSess)) {
      pendingTargets.push({ course: resolution.course, sess: matchedSess });
    }
  } else if (
    resolution.status === "NEEDS_SELECTION" &&
    resolution.candidateCourseCodes.length > 0
  ) {
    const candSet = new Set(resolution.candidateCourseCodes.map((c) => c.toUpperCase()));
    for (const cand of list) {
      if (!candSet.has(String(cand?.courseCode || "").trim().toUpperCase())) continue;
      const candSess =
        Number.isInteger(sessNum) && sessNum > 0 && Array.isArray(cand.sessions)
          ? cand.sessions.find((s: SyllabusSessionLike) => Number(s?.sessionNumber) === sessNum)
          : undefined;
      if (isSyllabusContentPendingVerification(cand, candSess)) {
        pendingTargets.push({ course: cand, sess: candSess });
      }
    }
  }

  const isPending = pendingTargets.length > 0;
  const matchedFields: Array<"topic" | "keyKnowledge" | "homeworkBrief"> = [];
  let matchedCourseCode: string | undefined = pendingTargets[0]?.course?.courseCode;

  // 1) Topic check: ALWAYS check placeholder markers even when course === null, plus pending targets (full & stripped core)
  const topicMatchesPlaceholder = Boolean(
    incomingTopicNorm && UNVERIFIED_SYLLABUS_PLACEHOLDER_RE.test(incomingTopicNorm)
  );
  let topicMatchesPendingFrame = false;
  if (incomingTopicNorm && isPending) {
    for (const t of pendingTargets) {
      const sylTopicNorm = normalizeSyllabusCompareText(t.sess?.topic || "");
      if (doesNormalizedTextMatchUnverifiedFrame(incomingTopicNorm, sylTopicNorm)) {
        topicMatchesPendingFrame = true;
        matchedCourseCode = t.course.courseCode;
        break;
      }
    }
  }
  if (topicMatchesPlaceholder || topicMatchesPendingFrame) {
    matchedFields.push("topic");
  }

  // 2) Key knowledge check: ALWAYS check placeholder markers even when course === null, plus pending targets
  if (incomingKnowledge.length > 0) {
    const knowledgeMatchesPlaceholder = incomingKnowledge.some((k) =>
      UNVERIFIED_SYLLABUS_PLACEHOLDER_RE.test(k)
    );
    let knowledgeMatchesPending = false;
    if (isPending && !knowledgeMatchesPlaceholder) {
      for (const t of pendingTargets) {
        const sylItems = Array.isArray(t.sess?.keyKnowledge)
          ? t.sess!.keyKnowledge
              .map((k) => normalizeSyllabusCompareText(String(k || "")))
              .filter(Boolean)
          : [];
        if (
          incomingKnowledge.some((k) =>
            sylItems.some((sk) => doesNormalizedTextMatchUnverifiedFrame(k, sk))
          )
        ) {
          knowledgeMatchesPending = true;
          matchedCourseCode = t.course.courseCode;
          break;
        }
      }
    }
    if (knowledgeMatchesPlaceholder || knowledgeMatchesPending) {
      matchedFields.push("keyKnowledge");
    }
  }

  // 3) Homework brief check: ALWAYS check placeholder markers even when course === null, plus pending targets
  if (incomingHwNorm) {
    const hwMatchesPlaceholder = UNVERIFIED_SYLLABUS_PLACEHOLDER_RE.test(incomingHwNorm);
    let hwMatchesPending = false;
    if (isPending && !hwMatchesPlaceholder) {
      for (const t of pendingTargets) {
        const sylHwNorm = normalizeSyllabusCompareText(t.sess?.homeworkBrief || "");
        if (doesNormalizedTextMatchUnverifiedFrame(incomingHwNorm, sylHwNorm)) {
          hwMatchesPending = true;
          matchedCourseCode = t.course.courseCode;
          break;
        }
      }
    }
    if (hwMatchesPlaceholder || hwMatchesPending) {
      matchedFields.push("homeworkBrief");
    }
  }

  if (matchedFields.length > 0) {
    const scopeLabel = matchedCourseCode
      ? `khóa '${matchedCourseCode}' Buổi ${sessNum}`
      : `lớp '${String(params.classCode || "").trim().toUpperCase()}' Buổi ${sessNum}`;
    return {
      blocked: true,
      isPendingVerification: true,
      code: "UNVERIFIED_SYLLABUS_CONTENT_BLOCKED",
      ...(matchedCourseCode ? { courseCode: matchedCourseCode } : {}),
      sessionNumber: sessNum,
      matchedFields,
      reason: `[UNVERIFIED_SYLLABUS_CONTENT_BLOCKED] Đã chặn ghi nội dung giáo trình chưa xác minh (PENDING_VERIFICATION) của ${scopeLabel} lên LMS (${matchedFields.join(", ")}). Vui lòng xác minh giáo trình tại Cài đặt Giáo trình hoặc chỉ lưu nhận xét học viên.`,
    };
  }

  return {
    blocked: false,
    isPendingVerification: isPending,
    ...(matchedCourseCode ? { courseCode: matchedCourseCode } : {}),
    ...(isPending ? { sessionNumber: sessNum } : {}),
    matchedFields: [],
  };
}
