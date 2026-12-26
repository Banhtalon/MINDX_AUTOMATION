import fs from "node:fs";
import { NextResponse } from "next/server";
import { googleFormRepo } from "@/lib/db/sqlite";
import {
  isValidPngBuffer,
  validateGoogleFormScreenshotPath,
} from "@/lib/google-form/form-submitter";
import { validateLocalRequest } from "@/lib/security/local-guard";
import { sanitizeErrorMessage } from "@/lib/security/secret-redactor";

export const dynamic = "force-dynamic";

const NO_STORE_HEADERS = {
  "Cache-Control": "no-store",
};

function parsePositiveSubmissionId(rawId: string): number | null {
  const trimmed = String(rawId || "").trim();
  if (!/^\d+$/.test(trimmed)) return null;
  const num = Number(trimmed);
  if (!Number.isSafeInteger(num) || num < 1) return null;
  return num;
}

export async function GET(
  req: Request,
  context: { params: Promise<{ id: string }> }
) {
  const localErr = validateLocalRequest(req);
  if (localErr) {
    localErr.headers.set("Cache-Control", "no-store");
    return localErr;
  }

  try {
    const { id: rawId } = await context.params;
    const id = parsePositiveSubmissionId(rawId);
    if (id === null) {
      return NextResponse.json(
        { success: false, error: "Mã bản ghi submission id không hợp lệ." },
        { status: 400, headers: NO_STORE_HEADERS }
      );
    }

    const sub = googleFormRepo.getSubmissionById(id);
    if (!sub) {
      return NextResponse.json(
        { success: false, error: `Không tìm thấy bản ghi nộp Form id=${id}.` },
        { status: 404, headers: NO_STORE_HEADERS }
      );
    }

    if (!sub.screenshotPath) {
      return NextResponse.json(
        { success: false, error: "Bản ghi này không có ảnh bằng chứng." },
        { status: 404, headers: NO_STORE_HEADERS }
      );
    }

    const validated = validateGoogleFormScreenshotPath(sub.screenshotPath);
    if (!validated.ok) {
      return NextResponse.json(
        { success: false, error: validated.error },
        { status: validated.httpStatus, headers: NO_STORE_HEADERS }
      );
    }

    const buf = fs.readFileSync(validated.resolvedPath);
    if (!isValidPngBuffer(buf)) {
      return NextResponse.json(
        {
          success: false,
          error: "[Security Exception] Tệp ảnh bằng chứng không đúng định dạng PNG hợp lệ.",
        },
        { status: 415, headers: NO_STORE_HEADERS }
      );
    }

    return new NextResponse(new Uint8Array(buf), {
      status: 200,
      headers: {
        "Content-Type": "image/png",
        "Content-Length": String(buf.length),
        "Cache-Control": "no-store",
        "X-Content-Type-Options": "nosniff",
      },
    });
  } catch (err) {
    return NextResponse.json(
      { success: false, error: sanitizeErrorMessage(err) },
      { status: 500, headers: NO_STORE_HEADERS }
    );
  }
}

export async function DELETE(
  req: Request,
  context: { params: Promise<{ id: string }> }
) {
  const localErr = validateLocalRequest(req);
  if (localErr) {
    localErr.headers.set("Cache-Control", "no-store");
    return localErr;
  }

  try {
    const { id: rawId } = await context.params;
    const id = parsePositiveSubmissionId(rawId);
    if (id === null) {
      return NextResponse.json(
        { success: false, error: "Mã bản ghi submission id không hợp lệ." },
        { status: 400, headers: NO_STORE_HEADERS }
      );
    }

    const sub = googleFormRepo.getSubmissionById(id);
    if (!sub) {
      return NextResponse.json(
        { success: false, error: `Không tìm thấy bản ghi nộp Form id=${id}.` },
        { status: 404, headers: NO_STORE_HEADERS }
      );
    }

    if (sub.screenshotPath) {
      const validated = validateGoogleFormScreenshotPath(sub.screenshotPath);
      if (!validated.ok && validated.httpStatus === 403) {
        return NextResponse.json(
          { success: false, error: validated.error },
          { status: 403, headers: NO_STORE_HEADERS }
        );
      }
      if (validated.ok) {
        try {
          fs.unlinkSync(validated.resolvedPath);
        } catch {
          // ignore if already removed concurrently
        }
      }
      googleFormRepo.clearSubmissionScreenshotPath(id);
    }

    return NextResponse.json(
      {
        success: true,
        deleted: true,
        id,
      },
      { headers: NO_STORE_HEADERS }
    );
  } catch (err) {
    return NextResponse.json(
      { success: false, error: sanitizeErrorMessage(err) },
      { status: 500, headers: NO_STORE_HEADERS }
    );
  }
}
