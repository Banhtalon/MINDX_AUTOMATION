import { NextResponse } from "next/server";
import {
  parseJsonPlainObjectBody,
  validateLocalRequest,
} from "@/lib/security/local-guard";
import { sanitizeErrorMessage } from "@/lib/security/secret-redactor";
import {
  calculateSha256,
  studentProgressSummaryRepo,
  studentRepo,
} from "@/lib/db/sqlite";
import {
  PROGRESS_AI_TEMPLATE_VERSION,
  buildStudentProgressProfile,
} from "@/lib/comments/student-progress-service";
import {
  redactContactInfoStrict,
  scrubPeerNamesAndContacts,
} from "@/lib/gemini/comment-generator";
import { callGeminiWithRetry, getGeminiModel } from "@/lib/gemini/client";
import { inspectSuspiciousCharacters } from "@/lib/comments/comment-qc-guard";
import { escapeRegExp } from "@/lib/ai/pii-anonymizer";
import { stripVietnameseDiacritics } from "@/lib/utils/vietnamese-match";

const VALID_CLASS_ID_RE = /^[A-Z0-9][A-Z0-9_-]{1,63}$/;
const MAX_CUSTOM_EXCERPT_CHARS = 6000;
const OUTPUT_EMAIL_RE = /[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}/;
const OUTPUT_PHONE_RE =
  /(?<![\p{L}\p{N}_/-])(?:\(\+?84\)|\+?84|\(0\d{1,3}\)|0)(?:[\s.\-()]?\d){8,11}(?![\p{L}\p{N}_/-])/u;

interface ProgressAiSummaryPayload {
  strengthsHighlight: string;
  progressTrendAndNotes: string;
  parentGuidance: string;
}

function parseJsonObjectFromGemini(rawText: string): Record<string, unknown> {
  const cleaned = String(rawText || "")
    .trim()
    .replace(/^```(?:json)?\s*/i, "")
    .replace(/\s*```$/i, "")
    .trim();
  const parsed = JSON.parse(cleaned);
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("Phản hồi Gemini không phải JSON object hợp lệ.");
  }
  return parsed as Record<string, unknown>;
}

function parseCachedSummaryObject(rawJson?: string | null): ProgressAiSummaryPayload | null {
  if (!rawJson || typeof rawJson !== "string") return null;
  try {
    const parsed = JSON.parse(rawJson);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    const strengthsHighlight =
      typeof parsed.strengthsHighlight === "string" ? parsed.strengthsHighlight.trim() : "";
    const progressTrendAndNotes =
      typeof parsed.progressTrendAndNotes === "string" ? parsed.progressTrendAndNotes.trim() : "";
    const parentGuidance =
      typeof parsed.parentGuidance === "string" ? parsed.parentGuidance.trim() : "";
    if (!strengthsHighlight || !progressTrendAndNotes || !parentGuidance) return null;
    return { strengthsHighlight, progressTrendAndNotes, parentGuidance };
  } catch {
    return null;
  }
}

function detectLeakedRosterNameInSummary(
  combinedText: string,
  allClassNames: string[]
): string | null {
  const nfc = combinedText.normalize("NFC");
  const asciiText = stripVietnameseDiacritics(nfc);
  for (const rawName of allClassNames) {
    const clean = String(rawName || "").normalize("NFC").trim().replace(/\s+/g, " ");
    const words = clean.split(" ").filter(Boolean);
    if (words.length < 2) continue;
    const fullRe = new RegExp(
      `(?<![\\p{L}\\p{N}])${escapeRegExp(clean)}(?![\\p{L}\\p{N}])`,
      "iu"
    );
    if (fullRe.test(nfc)) return clean;

    const asciiFull = stripVietnameseDiacritics(clean);
    if (asciiFull) {
      const asciiRe = new RegExp(`(?<![a-z0-9])${escapeRegExp(asciiFull)}(?![a-z0-9])`, "i");
      if (asciiRe.test(asciiText)) return clean;
    }

    if (words.length >= 3) {
      const lastTwo = words.slice(-2).join(" ");
      const callRe = new RegExp(
        `(?<![\\p{L}\\p{N}])${escapeRegExp(lastTwo)}(?![\\p{L}\\p{N}])`,
        "iu"
      );
      if (callRe.test(nfc)) return lastTwo;
    }

    const givenWord = words[words.length - 1] || "";
    if (givenWord.length >= 2) {
      const explicitPeerRefRe = new RegExp(
        `(?:bạn|em|học\\s+viên|cùng)\\s+${escapeRegExp(givenWord)}(?![\\p{L}\\p{N}])`,
        "iu"
      );
      if (explicitPeerRefRe.test(nfc)) return givenWord;
    }
  }
  return null;
}

function validateGeneratedProgressSummary(params: {
  summary: ProgressAiSummaryPayload;
  allClassStudentNames: string[];
  isLego: boolean;
}): { valid: boolean; reason?: string; code?: string } {
  const combined = [
    params.summary.strengthsHighlight,
    params.summary.progressTrendAndNotes,
    params.summary.parentGuidance,
  ].join("\n");

  const suspicious = inspectSuspiciousCharacters(combined);
  if (suspicious.hasLeakedTokens) {
    return {
      valid: false,
      code: "LEAKED_ANONYMIZATION_TOKEN",
      reason: `Kết quả AI còn chứa mã ẩn danh (${suspicious.leakedTokens.join(", ")}). Vui lòng thử lại.`,
    };
  }
  if (suspicious.hasSuspiciousChars) {
    return {
      valid: false,
      code: "SUSPICIOUS_CHARACTERS",
      reason: `Kết quả AI chứa ký tự lỗi/lạ (${suspicious.suspiciousTokens.join(", ") || "lỗi mã hóa"}). Vui lòng thử lại.`,
    };
  }
  if (OUTPUT_EMAIL_RE.test(combined)) {
    return {
      valid: false,
      code: "LEAKED_EMAIL",
      reason: "Kết quả AI làm lộ địa chỉ email. Hệ thống đã chặn lưu.",
    };
  }
  if (OUTPUT_PHONE_RE.test(combined)) {
    return {
      valid: false,
      code: "LEAKED_PHONE",
      reason: "Kết quả AI làm lộ số điện thoại. Hệ thống đã chặn lưu.",
    };
  }
  const leakedName = detectLeakedRosterNameInSummary(combined, params.allClassStudentNames);
  if (leakedName) {
    return {
      valid: false,
      code: "LEAKED_STUDENT_NAME",
      reason: "Kết quả AI có chứa tên học viên trong lớp thay vì xưng hô ẩn danh ('con'). Hệ thống đã chặn lưu.",
    };
  }
  if (
    params.isLego &&
    /(?:điểm\s*lý\s*thuyết|điểm\s*thực\s*hành|\bLT\s*[:/]\s*\d|\bTH\s*[:/]\s*\d)/i.test(combined)
  ) {
    return {
      valid: false,
      code: "LEGO_LT_TH_HALLUCINATION",
      reason: "Lớp LEGO không có điểm Lý thuyết / Thực hành nhưng kết quả AI lại nhắc tới LT/TH.",
    };
  }
  return { valid: true };
}

export async function POST(req: Request) {
  const guard = validateLocalRequest(req);
  if (guard) return guard;

  const parsedBody = await parseJsonPlainObjectBody(req);
  if (!parsedBody.ok) return parsedBody.response;
  const body = parsedBody.body;

  try {
    const classId =
      typeof body.classId === "string" ? body.classId.trim().toUpperCase() : "";
    const studentId =
      typeof body.studentId === "string" ? body.studentId.trim() : "";

    if (!classId || !VALID_CLASS_ID_RE.test(classId)) {
      return NextResponse.json(
        { success: false, error: "Tham số classId không hợp lệ." },
        { status: 400 }
      );
    }
    if (!studentId) {
      return NextResponse.json(
        { success: false, error: "Thiếu tham số studentId." },
        { status: 400 }
      );
    }

    let upToSessionNumber: number | undefined = undefined;
    if (body.upToSession !== undefined && body.upToSession !== null && body.upToSession !== "") {
      const n = Number(body.upToSession);
      if (!Number.isInteger(n) || n < 1 || n > 14) {
        return NextResponse.json(
          { success: false, error: "Tham số upToSession phải là số nguyên từ 1 đến 14." },
          { status: 400 }
        );
      }
      upToSessionNumber = n;
    }

    if (body.customExcerpt !== undefined && body.customExcerpt !== null && typeof body.customExcerpt !== "string") {
      return NextResponse.json(
        { success: false, error: "Tham số customExcerpt phải là chuỗi văn bản." },
        { status: 400 }
      );
    }
    if (typeof body.customExcerpt === "string" && body.customExcerpt.length > 8000) {
      return NextResponse.json(
        { success: false, error: "Nội dung trích lược gửi AI vượt quá giới hạn cho phép (8000 ký tự)." },
        { status: 400 }
      );
    }

    if (body.forceRefresh !== undefined && typeof body.forceRefresh !== "boolean") {
      return NextResponse.json(
        { success: false, error: "Tham số forceRefresh phải là kiểu boolean." },
        { status: 400 }
      );
    }
    const forceRefresh = body.forceRefresh === true;

    const expectedHistoryFingerprint =
      typeof body.expectedHistoryFingerprint === "string"
        ? body.expectedHistoryFingerprint.trim()
        : "";
    if (!expectedHistoryFingerprint || expectedHistoryFingerprint.length > 256) {
      return NextResponse.json(
        {
          success: false,
          code: "MISSING_EXPECTED_VERSION",
          error:
            "Thiếu dấu phiên bản dữ liệu (expectedHistoryFingerprint). Vui lòng tải lại hồ sơ trước khi gửi AI.",
        },
        { status: 400 }
      );
    }

    const expectedTeacherScopeKey =
      typeof body.expectedTeacherScopeKey === "string"
        ? body.expectedTeacherScopeKey.trim()
        : "";
    if (!expectedTeacherScopeKey || expectedTeacherScopeKey.length > 256) {
      return NextResponse.json(
        {
          success: false,
          code: "MISSING_EXPECTED_SCOPE",
          error:
            "Thiếu khóa phạm vi giáo viên (expectedTeacherScopeKey). Vui lòng tải lại hồ sơ trước khi gửi AI.",
        },
        { status: 400 }
      );
    }

    const dbStudent = studentRepo.findOne(studentId, classId);
    if (!dbStudent) {
      return NextResponse.json(
        {
          success: false,
          error: `Không tìm thấy học viên '${studentId}' trong lớp '${classId}'.`,
        },
        { status: 404 }
      );
    }

    const allClassStudents = studentRepo.findByClass(classId, false) || [];
    const allClassStudentNames = Array.from(
      new Set(
        [
          ...allClassStudents.map((s) => String(s?.fullName || "").trim()),
          String(dbStudent.fullName || "").trim(),
        ].filter(Boolean)
      )
    );

    // Build initial read-only scoped snapshot BEFORE checking cache / calling Gemini
    const initialProfile = buildStudentProgressProfile({
      classId,
      studentId,
      upToSessionNumber,
    });

    // MANDATORY PRE-CACHE VERSION & SCOPE GUARD (first send, cache hit, AND forceRefresh=true):
    // Reject 409 STALE_PROGRESS_DATA immediately with 0 Gemini calls, 0 cached return, 0 DB write!
    if (
      expectedHistoryFingerprint !== initialProfile.historyFingerprint ||
      expectedTeacherScopeKey !== initialProfile.scope.teacherScopeKey
    ) {
      return NextResponse.json(
        {
          success: false,
          code: "STALE_PROGRESS_DATA",
          stale: true,
          error:
            "Dữ liệu học tập hoặc phạm vi giáo viên đã thay đổi so với lúc mở hồ sơ. Vui lòng tải lại hồ sơ mới nhất trước khi gửi AI phân tích.",
        },
        { status: 409 }
      );
    }

    // MANDATORY EMPTY SCOPE / EMPTY LEARNING DATA GUARD (blocks even if old customExcerpt or forceRefresh is passed)
    if (!initialProfile.canAnalyzeAi) {
      return NextResponse.json(
        {
          success: false,
          code: initialProfile.aiUnavailableCode || "NO_LEARNING_DATA",
          error:
            initialProfile.aiUnavailableReason ||
            "Chưa có dữ liệu học tập thực tế trong phạm vi buổi học để AI phân tích.",
        },
        { status: 400 }
      );
    }

    const rawInputExcerpt =
      typeof body.customExcerpt === "string" && body.customExcerpt.trim()
        ? body.customExcerpt.trim()
        : initialProfile.previewExcerpt;

    // ALWAYS re-anonymize on the server before calling Gemini (even for teacher-edited customExcerpt!)
    const anonymizedExcerpt = scrubPeerNamesAndContacts(
      redactContactInfoStrict(rawInputExcerpt),
      dbStudent.fullName,
      "STUDENT_01",
      allClassStudentNames
    )
      .slice(0, MAX_CUSTOM_EXCERPT_CHARS)
      .trim();

    if (!anonymizedExcerpt) {
      return NextResponse.json(
        {
          success: false,
          error: "Chưa đủ dữ liệu học tập trong phạm vi buổi học để AI phân tích tiến bộ.",
        },
        { status: 400 }
      );
    }

    const excerptHash = calculateSha256(anonymizedExcerpt);

    // Check scoped SQLite cache first (0 AI calls when exact match & !forceRefresh)
    if (!forceRefresh) {
      const cachedRow = studentProgressSummaryRepo.findOne(
        initialProfile.scope.teacherScopeKey,
        classId,
        studentId,
        initialProfile.upToSessionNumber
      );
      if (
        cachedRow &&
        cachedRow.teacherScopeKey === initialProfile.scope.teacherScopeKey &&
        cachedRow.historyFingerprint === initialProfile.historyFingerprint &&
        cachedRow.excerptHash === excerptHash &&
        cachedRow.templateVersion === PROGRESS_AI_TEMPLATE_VERSION
      ) {
        const cachedSummary = parseCachedSummaryObject(cachedRow.summaryJson);
        if (cachedSummary) {
          return NextResponse.json({
            success: true,
            cached: true,
            summary: cachedSummary,
            updatedAt: cachedRow.updatedAt,
            historyFingerprint: cachedRow.historyFingerprint,
            excerptHash: cachedRow.excerptHash,
            templateVersion: cachedRow.templateVersion,
            anonymizedExcerpt,
          });
        }
      }
    }

    const prompt = `
Bạn là Giảng viên Sư phạm Công nghệ tại MindX Technology School.
Nhiệm vụ: Phân tích tiến bộ học tập của học viên (ẩn danh là STUDENT_01) dựa DUY NHẤT trên bản trích lược dữ liệu đã ẩn danh bên dưới.

### QUY TẮC CỨNG BẮT BUỘC:
1. **Xưng hô & Văn phong sư phạm hợp tác:** Xưng **"thầy"**, gọi học viên là **"con"**, gọi phụ huynh là **"ba mẹ"** hoặc **"gia đình"**. Ấm áp, khách quan, chân thực, không phóng đại, không miệt thị nhân cách.
2. **BÁM SÁT 100% DỮ LIỆU GỐC:**
   - Tuyệt đối KHÔNG tự bịa điểm số, sự kiện, lỗi kỷ luật hay thành tích không có trong trích lược.
   - Phân biệt rạch ròi giữa buổi **chưa học** / **chưa điểm danh** / **vắng**, giữa BTVN **chưa chấm** / **chưa nộp** / **yêu cầu làm lại** / **chưa đủ dữ liệu** với điểm số thực tế (tuyệt đối KHÔNG suy diễn "chưa đủ dữ liệu" thành "chưa nộp").
   - Nếu trích lược là hệ **LEGO Robotics**: TUYỆT ĐỐI KHÔNG nhắc tới điểm Lý thuyết (LT) hoặc Thực hành (TH).
   - Không khẳng định quá mức như "đã khắc phục hoàn toàn" nếu trích lược không có bằng chứng rõ ràng.
3. **AN TOÀN ẨN DANH TUYỆT ĐỐI:**
   - TUYỆT ĐỐI KHÔNG viết mã \`STUDENT_01\`, \`STUDENT_PEER\`, tên riêng học sinh, tên bạn cùng lớp, số điện thoại hay email trong bất kỳ mục nào (chỉ dùng đại từ **"con"** / **"bạn cùng lớp"**).
4. **Độ dài gọn súc tích:** Mỗi mục 2–4 câu tiếng Việt tự nhiên, rõ ý, dễ trao đổi với phụ huynh.

### TRÍCH LƯỢC DỮ LIỆU HỌC TẬP (ĐÃ ẨN DANH):
${anonymizedExcerpt}

### ĐỊNH DẠNG ĐẦU RA BẮT BUỘC (JSON DUY NHẤT):
{
  "strengthsHighlight": "Điểm nổi bật và thế mạnh xuyên suốt quá trình học của con...",
  "progressTrendAndNotes": "Xu hướng tiến bộ theo từng chặng và các điểm cần lưu ý một cách khách quan...",
  "parentGuidance": "Gợi ý cụ thể, thiết thực để ba mẹ đồng hành cùng con trong chặng tiếp theo..."
}
`.trim();

    const model = getGeminiModel();
    const rawGenerate = (model as unknown as {
      __rawGenerateContent?: typeof model.generateContent;
    }).__rawGenerateContent;
    const response = await callGeminiWithRetry(
      () =>
        typeof rawGenerate === "function"
          ? rawGenerate(prompt)
          : model.generateContent(prompt),
      { label: "student-progress-ai-summary" }
    );

    const rawText = response?.response?.text?.() || "";
    const parsedAi = parseJsonObjectFromGemini(rawText);
    const summary: ProgressAiSummaryPayload = {
      strengthsHighlight: String(parsedAi.strengthsHighlight || "").normalize("NFC").trim(),
      progressTrendAndNotes: String(parsedAi.progressTrendAndNotes || "").normalize("NFC").trim(),
      parentGuidance: String(parsedAi.parentGuidance || "").normalize("NFC").trim(),
    };

    if (!summary.strengthsHighlight || !summary.progressTrendAndNotes || !summary.parentGuidance) {
      return NextResponse.json(
        {
          success: false,
          rejected: true,
          code: "INCOMPLETE_AI_SUMMARY",
          error: "AI chưa trả về đủ 3 mục phân tích tiến bộ. Vui lòng thử lại.",
        },
        { status: 422 }
      );
    }

    const safetyCheck = validateGeneratedProgressSummary({
      summary,
      allClassStudentNames,
      isLego: initialProfile.overview.isLego,
    });
    if (!safetyCheck.valid) {
      return NextResponse.json(
        {
          success: false,
          rejected: true,
          code: safetyCheck.code || "SAFETY_REJECTED",
          error: safetyCheck.reason || "Kết quả AI không đạt kiểm tra an toàn dữ liệu.",
        },
        { status: 422 }
      );
    }

    // CRITICAL TOCTOU GUARD: Recompute LIVE historyFingerprint & teacherScopeKey BEFORE persisting to SQLite!
    const freshProfile = buildStudentProgressProfile({
      classId,
      studentId,
      upToSessionNumber,
    });

    if (
      !freshProfile.canAnalyzeAi ||
      freshProfile.historyFingerprint !== initialProfile.historyFingerprint ||
      freshProfile.scope.teacherScopeKey !== initialProfile.scope.teacherScopeKey
    ) {
      return NextResponse.json(
        {
          success: false,
          code: "STALE_PROGRESS_DATA",
          stale: true,
          error:
            "Dữ liệu học tập hoặc phạm vi giáo viên đã thay đổi trong lúc AI đang phân tích. Kết quả cũ đã bị hủy (không lưu vào bộ nhớ đệm) — vui lòng tải lại và thử lại.",
        },
        { status: 409 }
      );
    }

    const saved = studentProgressSummaryRepo.upsert({
      teacherScopeKey: freshProfile.scope.teacherScopeKey,
      classId,
      studentId,
      upToSessionNumber: freshProfile.upToSessionNumber,
      templateVersion: PROGRESS_AI_TEMPLATE_VERSION,
      historyFingerprint: freshProfile.historyFingerprint,
      excerptHash,
      summaryJson: JSON.stringify(summary),
    });

    return NextResponse.json({
      success: true,
      cached: false,
      summary,
      updatedAt: saved.updatedAt,
      historyFingerprint: saved.historyFingerprint,
      excerptHash: saved.excerptHash,
      templateVersion: saved.templateVersion,
      anonymizedExcerpt,
    });
  } catch (err: unknown) {
    return NextResponse.json(
      { success: false, error: sanitizeErrorMessage(err) },
      { status: 500 }
    );
  }
}
