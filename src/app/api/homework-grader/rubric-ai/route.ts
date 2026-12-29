import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { NextResponse } from "next/server";
import { validateLocalRequest } from "@/lib/security/local-guard";
import { assertPathAllowed } from "@/lib/security/path-allowlist";
import {
  ConfigFileCorruptError,
  getGradingRubrics,
  resolveConfigDir,
  saveGradingRubrics,
  type GradingRubric,
} from "@/lib/db/json-config";
import {
  generateCheckpointRubricWithAi,
} from "@/lib/gemini/checkpoint-rubric-generator";
import {
  isValidSafeRubricId,
  resolveRubricDatasetFiles,
} from "@/lib/file-parsers/python-notebook-verifier";
import {
  buildCanonicalRubricId,
  extractCourseCodeFromClassCode,
  isHomeworkRubricId,
  resolveRubricForTarget,
} from "@/lib/checkpoint/checkpoint-column-resolver";
import type { HomeworkLessonKind } from "@/lib/types";
import { sanitizeErrorMessage } from "@/lib/security/secret-redactor";

const MAX_IMAGE_BYTES = 10 * 1024 * 1024;
const MAX_IMAGE_B64_CHARS = Math.ceil((MAX_IMAGE_BYTES * 4) / 3) + 1024;
const MAX_DATASET_BYTES = 5 * 1024 * 1024;
const MAX_DATASET_B64_CHARS = Math.ceil((MAX_DATASET_BYTES * 4) / 3) + 1024;

function getCheckpointDatasetDir(rubricId: string): string {
  if (!isValidSafeRubricId(rubricId)) {
    throw new Error(`Mã Barem (rubricId='${rubricId}') không hợp lệ.`);
  }
  const safeId = String(rubricId).trim();
  const configRoot = assertPathAllowed(resolveConfigDir());
  const datasetsBase = assertPathAllowed(path.resolve(configRoot, "checkpoint-datasets"));
  const candidateDir = path.resolve(datasetsBase, safeId);
  const normBase =
    process.platform === "win32" ? datasetsBase.toLowerCase() : datasetsBase;
  const normCandidate =
    process.platform === "win32" ? candidateDir.toLowerCase() : candidateDir;
  if (!normCandidate.startsWith(normBase + path.sep)) {
    throw new Error(`[Security Exception] Đường dẫn dataset '${rubricId}' không hợp lệ.`);
  }
  return assertPathAllowed(candidateDir);
}

function buildSiblingTempPath(dirPath: string, baseName: string): string {
  const suffix = `${process.pid}.${Date.now()}.${crypto.randomBytes(4).toString("hex")}`;
  return assertPathAllowed(path.join(dirPath, `.${baseName}.${suffix}.tmp`));
}

function cleanupFileQuietly(filePath: string): void {
  try {
    fs.unlinkSync(filePath);
  } catch (err: any) {
    if (err?.code !== "ENOENT") {
      // Best-effort temp cleanup
    }
  }
}

function cleanupEmptyDirQuietly(dirPath: string): void {
  try {
    const remaining = fs.readdirSync(dirPath);
    if (remaining.length === 0) {
      fs.rmdirSync(dirPath);
    }
  } catch {
    // Best-effort empty dir cleanup
  }
}

function detectAllowedImageMime(buf: Buffer): string | null {
  if (
    buf.length >= 8 &&
    buf[0] === 0x89 &&
    buf[1] === 0x50 &&
    buf[2] === 0x4e &&
    buf[3] === 0x47 &&
    buf[4] === 0x0d &&
    buf[5] === 0x0a &&
    buf[6] === 0x1a &&
    buf[7] === 0x0a
  ) {
    return "image/png";
  }
  if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) {
    return "image/jpeg";
  }
  if (
    buf.length >= 12 &&
    buf.toString("ascii", 0, 4) === "RIFF" &&
    buf.toString("ascii", 8, 12) === "WEBP"
  ) {
    return "image/webp";
  }
  return null;
}

export async function GET(req: Request) {
  const guard = validateLocalRequest(req);
  if (guard) return guard;

  try {
    const url = new URL(req.url);
    const classCode = (url.searchParams.get("classCode") || "").trim().toUpperCase();
    const sessionNumber = Number(url.searchParams.get("sessionNumber") || 5);
    const rawKind = (url.searchParams.get("lessonKind") || "").trim().toUpperCase();
    const lessonKind: HomeworkLessonKind | undefined =
      rawKind === "HOMEWORK" || rawKind === "CHECKPOINT"
        ? (rawKind as HomeworkLessonKind)
        : undefined;
    const courseCode =
      (url.searchParams.get("courseCode") || "").trim().toUpperCase() ||
      extractCourseCodeFromClassCode(classCode);

    const allRubrics = getGradingRubrics();
    const matched = resolveRubricForTarget(allRubrics, {
      classCode,
      courseCode,
      sessionNumber,
      lessonKind,
    });

    const datasetFiles = matched
      ? resolveRubricDatasetFiles(matched.rubricId).map((d) => d.fileName)
      : [];

    return NextResponse.json({
      success: true,
      data: {
        courseCode,
        sessionNumber,
        lessonKind: lessonKind || (sessionNumber === 5 || sessionNumber === 9 ? "CHECKPOINT" : "HOMEWORK"),
        rubric: matched,
        datasetFiles,
      },
    });
  } catch (err: any) {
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
      { success: false, error: sanitizeErrorMessage(err) },
      { status: 500 }
    );
  }
}

export async function POST(req: Request) {
  const guard = validateLocalRequest(req);
  if (guard) return guard;

  try {
    const body = await req.json();
    const mode = String(body.mode || "generate_ai").trim();
    const classCode = String(body.classCode || "").trim().toUpperCase();
    const sessionNumber = Number(body.sessionNumber || 5);
    if (!Number.isInteger(sessionNumber) || sessionNumber < 1 || sessionNumber > 14) {
      return NextResponse.json(
        { success: false, error: "Số buổi học (sessionNumber) không hợp lệ." },
        { status: 400 }
      );
    }

    const rawCourseCode =
      String(body.courseCode || "").trim().toUpperCase() ||
      extractCourseCodeFromClassCode(classCode);
    const courseCode = rawCourseCode.replace(/[^A-Z0-9_-]/g, "");
    if (!courseCode || courseCode.length > 32) {
      return NextResponse.json(
        { success: false, error: "Mã khóa học (courseCode) không hợp lệ." },
        { status: 400 }
      );
    }

    const rawLessonKind = String(body.lessonKind || "").trim().toUpperCase();
    const lessonKind: HomeworkLessonKind =
      rawLessonKind === "HOMEWORK" || rawLessonKind === "CHECKPOINT"
        ? (rawLessonKind as HomeworkLessonKind)
        : sessionNumber === 5 || sessionNumber === 9
        ? "CHECKPOINT"
        : "HOMEWORK";

    const rawRubricId = String(body.rubricId || "").trim();
    const rubricId =
      rawRubricId || buildCanonicalRubricId(courseCode, sessionNumber, lessonKind);
    if (!isValidSafeRubricId(rubricId)) {
      return NextResponse.json(
        {
          success: false,
          error:
            "Mã Barem (rubricId) không hợp lệ (chỉ cho phép chữ cái, chữ số, '_' hoặc '-', độ dài 2..64 ký tự).",
        },
        { status: 400 }
      );
    }
    if (lessonKind === "CHECKPOINT" && isHomeworkRubricId(rubricId)) {
      return NextResponse.json(
        {
          success: false,
          error: `Mã Barem '${rubricId}' mang hậu tố bài tập về nhà (_HW_) nhưng lại chọn loại 'CHECKPOINT'.`,
        },
        { status: 400 }
      );
    }

    // Validate optional reference dataset in RAM first (write to disk ONLY after rubric validation/generation succeeds!)
    let datasetPreviewText = "";
    let savedDatasetFileName = "";
    let pendingDatasetWrite: { dsDir: string; safeName: string; buf: Buffer } | null = null;
    if (body.datasetFile && typeof body.datasetFile === "object") {
      const rawName = path.basename(String(body.datasetFile.fileName || "dataset.csv").trim());
      const safeName = rawName.replace(/[^a-zA-Z0-9._-]/g, "_").replace(/^\.+/, "");
      const ext = path.extname(safeName).toLowerCase();
      if (!safeName || ![".csv", ".tsv", ".json", ".txt"].includes(ext)) {
        return NextResponse.json(
          {
            success: false,
            error: "Tệp dữ liệu mẫu chỉ hỗ trợ định dạng .csv, .tsv, .json hoặc .txt.",
          },
          { status: 400 }
        );
      }
      const b64 = String(body.datasetFile.base64Data || "")
        .replace(/^data:[^;]+;base64,/, "")
        .trim();
      if (!b64 || b64.length > MAX_DATASET_B64_CHARS) {
        return NextResponse.json(
          { success: false, error: "Tệp dữ liệu mẫu rỗng hoặc vượt quá giới hạn 5MB." },
          { status: 400 }
        );
      }
      const buf = Buffer.from(b64, "base64");
      if (buf.length === 0 || buf.length > MAX_DATASET_BYTES) {
        return NextResponse.json(
          { success: false, error: "Tệp dữ liệu mẫu rỗng hoặc vượt quá giới hạn 5MB." },
          { status: 400 }
        );
      }
      const dsDir = getCheckpointDatasetDir(rubricId);
      pendingDatasetWrite = { dsDir, safeName, buf };
      savedDatasetFileName = safeName;
      datasetPreviewText = buf.toString("utf8").slice(0, 3000);
    } else {
      const existingDs = resolveRubricDatasetFiles(rubricId);
      if (existingDs.length > 0) {
        savedDatasetFileName = existingDs[0].fileName;
        datasetPreviewText = existingDs[0].buffer.toString("utf8").slice(0, 3000);
      }
    }

    let finalRubric: GradingRubric;

    if (mode === "save_manual" || mode === "save") {
      const rawRubric = body.rubric && typeof body.rubric === "object" ? body.rubric : body;
      const rawCriteria = Array.isArray(rawRubric.criteria) ? rawRubric.criteria : [];
      if (rawCriteria.length < 1 || rawCriteria.length > 8) {
        return NextResponse.json(
          {
            success: false,
            error: "Barem chấm điểm phải có từ 1 đến 8 tiêu chí.",
          },
          { status: 400 }
        );
      }

      const validatedCriteria: GradingRubric["criteria"] = [];
      const seenCriterionIds = new Set<string>();
      let sumPoints = 0;
      for (let i = 0; i < rawCriteria.length; i++) {
        const c = rawCriteria[i];
        const cName = String(c?.name || "").trim();
        const cMax = Number(c?.maxPoints);
        if (!cName) {
          return NextResponse.json(
            { success: false, error: `Tiêu chí #${i + 1} không được để trống tên.` },
            { status: 400 }
          );
        }
        if (!Number.isInteger(cMax) || cMax <= 0 || cMax > 100) {
          return NextResponse.json(
            {
              success: false,
              error: `Điểm tối đa của tiêu chí '${cName}' phải là số nguyên dương (1..100).`,
            },
            { status: 400 }
          );
        }
        const resolvedCritId =
          String(c?.criterionId || "").trim().replace(/[^A-Za-z0-9_-]/g, "") ||
          `CRIT_${String(i + 1).padStart(2, "0")}`;
        if (seenCriterionIds.has(resolvedCritId)) {
          return NextResponse.json(
            {
              success: false,
              error: `Trùng lặp mã tiêu chí '${resolvedCritId}' trong Barem. Mỗi tiêu chí phải có mã riêng biệt.`,
            },
            { status: 400 }
          );
        }
        seenCriterionIds.add(resolvedCritId);
        sumPoints += cMax;
        validatedCriteria.push({
          criterionId: resolvedCritId,
          name: cName,
          maxPoints: cMax,
          description:
            String(c?.description || "").trim() || "Hoàn thành đúng yêu cầu của tiêu chí.",
          expectedSnippetOrConcept: String(c?.expectedSnippetOrConcept || "").trim(),
        });
      }

      if (sumPoints !== 100) {
        return NextResponse.json(
          {
            success: false,
            error: `Tổng điểm các tiêu chí hiện tại là ${sumPoints}/100. Vui lòng điều chỉnh đúng bằng 100 điểm nguyên.`,
          },
          { status: 400 }
        );
      }

      finalRubric = {
        rubricId,
        courseCode,
        sessionNumber,
        lessonKind,
        assignmentTitle: String(
          rawRubric.assignmentTitle ||
            (lessonKind === "HOMEWORK"
              ? `Bài tập về nhà (${courseCode} - Buổi ${sessionNumber})`
              : `Checkpoint (${courseCode} - Buổi ${sessionNumber})`)
        ).trim(),
        assignmentPrompt: String(rawRubric.assignmentPrompt || body.promptText || "").trim(),
        maxTotalScore: 100,
        criteria: validatedCriteria,
      };
    } else {
      const imageParts: Array<{ inlineData: { mimeType: string; data: string } }> = [];
      const rawImages = Array.isArray(body.promptImages)
        ? body.promptImages
        : Array.isArray(body.images)
        ? body.images
        : [];
      for (const img of rawImages.slice(0, 3)) {
        const rawStr =
          typeof img === "string" ? img : String(img?.base64Data || img?.dataUrl || "");
        const cleanB64 = rawStr.replace(/^data:[^;]+;base64,/, "").trim();
        if (!cleanB64) continue;
        if (cleanB64.length > MAX_IMAGE_B64_CHARS) {
          return NextResponse.json(
            { success: false, error: "Ảnh đề bài vượt quá dung lượng tối đa 10MB." },
            { status: 400 }
          );
        }
        const imgBuf = Buffer.from(cleanB64, "base64");
        if (imgBuf.length === 0 || imgBuf.length > MAX_IMAGE_BYTES) {
          return NextResponse.json(
            { success: false, error: "Ảnh đề bài rỗng hoặc vượt quá 10MB." },
            { status: 400 }
          );
        }
        const mime = detectAllowedImageMime(imgBuf);
        if (!mime) {
          return NextResponse.json(
            { success: false, error: "Ảnh đề bài phải là PNG, JPG hoặc WEBP hợp lệ." },
            { status: 400 }
          );
        }
        imageParts.push({ inlineData: { mimeType: mime, data: imgBuf.toString("base64") } });
      }

      const promptTextVal = String(body.promptText ?? body.assignmentPrompt ?? "").trim();
      if (!promptTextVal && imageParts.length === 0) {
        return NextResponse.json(
          {
            success: false,
            error: "Vui lòng nhập nội dung đề bài hoặc tải lên ít nhất 1 ảnh chụp đề bài.",
          },
          { status: 400 }
        );
      }

      // Fail-closed pre-check before spending Gemini API tokens when grading_rubrics.json is corrupt
      getGradingRubrics();

      const generated = await generateCheckpointRubricWithAi({
        courseCode,
        sessionNumber,
        lessonKind,
        rubricId,
        promptText: promptTextVal,
        imageParts,
        datasetPreviewText,
        datasetFileName: savedDatasetFileName,
      });
      finalRubric = {
        ...generated,
        rubricId,
        courseCode,
        sessionNumber,
        lessonKind,
        assignmentTitle:
          String(body.assignmentTitle || "").trim() || generated.assignmentTitle,
      };
    }

    // Read & validate grading_rubrics.json BEFORE writing pendingDatasetWrite to disk
    // so a corrupt grading_rubrics.json causes ZERO disk writes (neither dataset nor rubrics mutated).
    // Then write the dataset BEFORE committing saveGradingRubrics (rolling back dataset on save failure)
    // so a failed dataset write never leaves a rubric saved without its dataset.
    const allRubrics = getGradingRubrics();
    const finalIsHw = lessonKind === "HOMEWORK" || isHomeworkRubricId(finalRubric.rubricId);
    const existingIdx = allRubrics.findIndex((r) => {
      if (r.rubricId.toUpperCase() === finalRubric.rubricId.toUpperCase()) return true;
      if (r.courseCode.toUpperCase() !== courseCode || Number(r.sessionNumber) !== sessionNumber) {
        return false;
      }
      const rIsHw =
        r.lessonKind === "HOMEWORK" ||
        isHomeworkRubricId(r.rubricId) ||
        (r.lessonKind !== "CHECKPOINT" && sessionNumber !== 5 && sessionNumber !== 9);
      return rIsHw === finalIsHw;
    });
    if (existingIdx >= 0) {
      allRubrics[existingIdx] = finalRubric;
    } else {
      allRubrics.push(finalRubric);
    }

    let wroteDatasetPath: string | null = null;
    let prevDatasetBytes: Buffer | null = null;
    let createdDatasetDir = false;
    if (pendingDatasetWrite) {
      const targetDsFile = assertPathAllowed(
        path.join(pendingDatasetWrite.dsDir, pendingDatasetWrite.safeName)
      );
      let targetStat: fs.Stats | null = null;
      try {
        targetStat = fs.lstatSync(targetDsFile);
      } catch (statErr: any) {
        if (statErr?.code !== "ENOENT") {
          throw statErr;
        }
      }
      if (targetStat) {
        if (targetStat.isSymbolicLink()) {
          throw new Error(
            "[Security Exception] Không cho phép ghi đè symlink trong thư mục dataset."
          );
        }
        if (targetStat.isDirectory()) {
          throw new Error(
            `Không thể ghi tệp dữ liệu mẫu '${pendingDatasetWrite.safeName}' vì đường dẫn đích đang là thư mục.`
          );
        }
        if (targetStat.isFile()) {
          prevDatasetBytes = fs.readFileSync(targetDsFile);
        }
      }
      const dirExistedBefore = fs.existsSync(pendingDatasetWrite.dsDir);
      fs.mkdirSync(pendingDatasetWrite.dsDir, { recursive: true });
      createdDatasetDir = !dirExistedBefore;

      const tmpDsPath = buildSiblingTempPath(
        pendingDatasetWrite.dsDir,
        pendingDatasetWrite.safeName
      );
      try {
        fs.writeFileSync(tmpDsPath, pendingDatasetWrite.buf);
        fs.renameSync(tmpDsPath, targetDsFile);
        wroteDatasetPath = targetDsFile;
      } catch (writeErr) {
        cleanupFileQuietly(tmpDsPath);
        if (createdDatasetDir) {
          cleanupEmptyDirQuietly(pendingDatasetWrite.dsDir);
        }
        throw writeErr;
      }
    }

    try {
      saveGradingRubrics(allRubrics);
    } catch (saveErr) {
      if (wroteDatasetPath && pendingDatasetWrite) {
        let rollbackTmpPath: string | null = null;
        try {
          if (prevDatasetBytes !== null) {
            rollbackTmpPath = buildSiblingTempPath(
              pendingDatasetWrite.dsDir,
              `${pendingDatasetWrite.safeName}.rollback`
            );
            fs.writeFileSync(rollbackTmpPath, prevDatasetBytes);
            fs.renameSync(rollbackTmpPath, wroteDatasetPath);
          } else {
            fs.unlinkSync(wroteDatasetPath);
            if (createdDatasetDir) {
              cleanupEmptyDirQuietly(pendingDatasetWrite.dsDir);
            }
          }
        } catch (rollbackErr) {
          if (rollbackTmpPath) {
            cleanupFileQuietly(rollbackTmpPath);
          }
          const saveMsg = saveErr instanceof Error ? saveErr.message : String(saveErr);
          const rbMsg = rollbackErr instanceof Error ? rollbackErr.message : String(rollbackErr);
          throw new Error(
            `Lưu Barem thất bại (${saveMsg}) và hoàn tác tệp dữ liệu mẫu '${pendingDatasetWrite.safeName}' cũng gặp lỗi (${rbMsg}). Vui lòng kiểm tra thủ công thư mục checkpoint-datasets.`
          );
        }
      }
      throw saveErr;
    }

    const datasetFiles = resolveRubricDatasetFiles(finalRubric.rubricId).map((d) => d.fileName);

    return NextResponse.json({
      success: true,
      data: {
        rubric: finalRubric,
        datasetFiles,
      },
    });
  } catch (err: any) {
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
      { success: false, error: sanitizeErrorMessage(err) },
      { status: 500 }
    );
  }
}
