import { NextResponse } from "next/server";
import { validateLocalRequest, parseJsonPlainObjectBody } from "@/lib/security/local-guard";
import { getGeminiModel } from "@/lib/gemini/client";
import { parseBtvnImageOcrResponse } from "@/lib/homework/lms-btvn-lookup";
import { sanitizeErrorMessage } from "@/lib/security/secret-redactor";

export async function POST(req: Request) {
  const guard = validateLocalRequest(req);
  if (guard) return guard;

  const parsedBody = await parseJsonPlainObjectBody(req);
  if (!parsedBody.ok) return parsedBody.response;

  try {
    const body = parsedBody.body;
    const { imageBase64, mimeType, expectedActiveStudents, classRosterFullNames } = body;

    if (!imageBase64 || typeof imageBase64 !== "string" || !imageBase64.trim()) {
      return NextResponse.json(
        { success: false, error: "Vui lòng chọn ảnh chụp danh sách nộp BTVN." },
        { status: 400 }
      );
    }

    const cleanBase64 = imageBase64.replace(/^data:[^;]+;base64,/, "").trim();
    const safeMimeType =
      typeof mimeType === "string" && mimeType.startsWith("image/")
        ? mimeType
        : "image/png";

    const model = getGeminiModel();
    const prompt = `Bạn là trợ lý giáo viên kiểm tra tình trạng làm Bài tập về nhà (BTVN) từ ảnh chụp màn hình hệ thống LMS/Denise.
Hãy đọc bảng danh sách học sinh trong ảnh và trả về đúng 1 JSON object theo cấu trúc:
{
  "unsubmittedStudents": ["Tên học sinh chưa nộp 1"],
  "redoStudents": ["Tên học sinh bị yêu cầu làm lại / REDO 1"],
  "totalStudentsInImage": 8,
  "isTableComplete": true,
  "hasTruncationOrCutOff": false
}
Quy tắc:
1. Lọc ra TẤT CẢ học sinh có trạng thái "Not submitted" / "Chưa nộp" vào mảng "unsubmittedStudents".
2. Lọc ra TẤT CẢ học sinh có trạng thái "REDO" / "Yêu cầu làm lại" / "Chưa nộp lại" vào mảng "redoStudents".
3. Đếm chính xác tổng số dòng học sinh hiển thị rõ ràng trong ảnh vào "totalStudentsInImage" (nếu không đọc được danh sách, trả về 0).
4. Đặt "hasTruncationOrCutOff": true và "isTableComplete": false nếu bảng bị cắt nửa dòng, có thanh cuộn chưa hiển thị hết, ảnh mờ, hoặc không chắc đủ danh sách lớp.
5. Nếu tất cả học sinh hiển thị trong ảnh đều đã "Submitted" / "Marked" đầy đủ, trả về mảng rỗng [] cho cả "unsubmittedStudents" và "redoStudents".`;

    const result = await model.generateContent([
      prompt,
      {
        inlineData: {
          data: cleanBase64,
          mimeType: safeMimeType,
        },
      },
    ]);

    const rawText = result.response.text();
    const ocr = parseBtvnImageOcrResponse(rawText, {
      expectedActiveStudents:
        typeof expectedActiveStudents === "number" ? expectedActiveStudents : undefined,
      classRosterFullNames: Array.isArray(classRosterFullNames)
        ? classRosterFullNames.map((n) => String(n || "").trim()).filter(Boolean)
        : undefined,
    });

    if (!ocr.valid) {
      return NextResponse.json(
        {
          success: false,
          code: ocr.code || "OCR_EMPTY_OR_INVALID",
          error: ocr.error || "Không đọc được danh sách học sinh hợp lệ từ ảnh chụp BTVN.",
          data: {
            previewOnly: true,
            verifiedFullClass: false,
            canClaimAllSubmitted: false,
            unsubmittedRawNames: [],
            unsubmittedShortNames: [],
            redoRawNames: [],
            redoShortNames: [],
            needsReviewStudents: [],
            totalStudentsInImage: 0,
            hasTruncationOrCutOff: true,
            part2Text: "",
            warning: ocr.warning,
          },
        },
        { status: 422 }
      );
    }

    return NextResponse.json({
      success: true,
      data: {
        previewOnly: ocr.previewOnly,
        verifiedFullClass: ocr.verifiedFullClass,
        canClaimAllSubmitted: ocr.canClaimAllSubmitted,
        unsubmittedRawNames: ocr.unsubmittedRawNames,
        unsubmittedShortNames: ocr.unsubmittedShortNames,
        redoRawNames: ocr.redoRawNames,
        redoShortNames: ocr.redoShortNames,
        needsReviewStudents: Array.isArray(ocr.needsReviewStudents)
          ? ocr.needsReviewStudents
          : [],
        totalStudentsInImage: ocr.totalStudentsInImage,
        hasTruncationOrCutOff: ocr.hasTruncationOrCutOff,
        part2Text: ocr.part2Text,
        warning: ocr.warning,
      },
    });
  } catch (err: any) {
    return NextResponse.json(
      {
        success: false,
        error: sanitizeErrorMessage(err),
      },
      { status: 500 }
    );
  }
}
