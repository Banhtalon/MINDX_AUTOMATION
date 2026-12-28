import { NextResponse } from "next/server";
import { resolveAndInspectGoogleFormUrl } from "@/lib/google-form/form-inspector";
import {
  parseJsonPlainObjectBody,
  validateLocalRequest,
} from "@/lib/security/local-guard";
import { sanitizeErrorMessage } from "@/lib/security/secret-redactor";

export const dynamic = "force-dynamic";

const NO_STORE_HEADERS = {
  "Cache-Control": "no-store",
};

export async function POST(req: Request) {
  const localErr = validateLocalRequest(req);
  if (localErr) {
    localErr.headers.set("Cache-Control", "no-store");
    return localErr;
  }

  const parsed = await parseJsonPlainObjectBody(req);
  if (!parsed.ok) {
    parsed.response.headers.set("Cache-Control", "no-store");
    return parsed.response;
  }

  const rawUrl = typeof parsed.body.formUrl === "string" ? parsed.body.formUrl.trim() : "";
  if (!rawUrl) {
    return NextResponse.json(
      {
        success: false,
        code: "INVALID_URL",
        error: "Vui lòng nhập liên kết Google Form (hoặc link rút gọn forms.gle) trước khi quét.",
      },
      { status: 400, headers: NO_STORE_HEADERS }
    );
  }

  try {
    const allowLocalTestOrigin = process.env.MINDX_GOOGLE_FORM_ALLOW_LOCAL_TEST === "1";
    const result = await resolveAndInspectGoogleFormUrl(rawUrl, {
      allowLocalTestOrigin,
    });

    if (!result.ok) {
      return NextResponse.json(
        {
          success: false,
          code: result.code,
          error: result.error,
        },
        { status: result.httpStatus, headers: NO_STORE_HEADERS }
      );
    }

    return NextResponse.json(
      {
        success: true,
        inspection: result.inspection,
      },
      { headers: NO_STORE_HEADERS }
    );
  } catch (err) {
    return NextResponse.json(
      {
        success: false,
        error: sanitizeErrorMessage(err),
      },
      { status: 500, headers: NO_STORE_HEADERS }
    );
  }
}
