import { NextResponse } from "next/server";
import { getDynamicAdminConfig } from "@/lib/config";
import {
  adminCenterRepo,
  type AdminTeacherDirectoryRecord,
  type AdminTeacherIdentityLinkRecord,
} from "@/lib/db/sqlite";
import {
  parseJsonPlainObjectBody,
  validateLocalRequest,
} from "@/lib/security/local-guard";
import { sanitizeErrorMessage } from "@/lib/security/secret-redactor";
import { normalizeVietnameseNamePreserveTones } from "@/lib/utils/vietnamese-match";
import type { AdminTeacherIdentityLinkDto } from "@/lib/admin-center/admin-types";

export const dynamic = "force-dynamic";

const CENTER_CODE_REGEX = /^[A-Z0-9_-]{2,32}$/;

function resolveCenterCode(rawCenter: unknown): {
  ok: true;
  centerCode: string;
} | {
  ok: false;
  response: NextResponse;
} {
  if (rawCenter !== undefined && rawCenter !== null && typeof rawCenter !== "string") {
    return {
      ok: false,
      response: NextResponse.json(
        {
          success: false,
          code: "INVALID_CENTER_CODE",
          error: "centerCode phải là chuỗi hợp lệ.",
        },
        { status: 400 }
      ),
    };
  }
  const adminCfg = getDynamicAdminConfig();
  const raw = typeof rawCenter === "string" ? rawCenter.trim() : "";
  const candidate = String(raw || adminCfg.adminCenterCode || "205ALHP")
    .trim()
    .toUpperCase();

  if (!candidate || !CENTER_CODE_REGEX.test(candidate)) {
    return {
      ok: false,
      response: NextResponse.json(
        {
          success: false,
          code: "INVALID_CENTER_CODE",
          error: "Mã cơ sở không hợp lệ.",
        },
        { status: 400 }
      ),
    };
  }
  return { ok: true, centerCode: candidate };
}

function enrichLinkDto(
  link: AdminTeacherIdentityLinkRecord,
  directoryById: Map<string, AdminTeacherDirectoryRecord>
): AdminTeacherIdentityLinkDto {
  const dirEntry = directoryById.get(String(link.lmsTeacherId || "").trim());
  return {
    id: link.id,
    centerCode: link.centerCode,
    exactNameTones: link.exactNameTones,
    lmsTeacherId: link.lmsTeacherId,
    ...(dirEntry?.fullName ? { teacherFullName: dirEntry.fullName } : {}),
    ...(dirEntry?.username ? { teacherUsername: dirEntry.username } : {}),
    hasVerifiedWorkEmail: Boolean(
      dirEntry && dirEntry.isActive === 1 && String(dirEntry.workEmail || "").trim()
    ),
    confirmedBy: link.confirmedBy,
    status: link.status,
    invalidatedReason: link.invalidatedReason,
    confirmedAt: link.confirmedAt,
    updatedAt: link.updatedAt,
  };
}

export async function GET(req: Request) {
  const denied = validateLocalRequest(req);
  if (denied) return denied;

  try {
    const url = new URL(req.url);
    const centerResolved = resolveCenterCode(url.searchParams.get("centerCode"));
    if (!centerResolved.ok) return centerResolved.response;
    const { centerCode } = centerResolved;

    const directory = adminCenterRepo.listTeacherDirectory(centerCode);
    const directoryById = new Map<string, AdminTeacherDirectoryRecord>();
    let activeDirectoryCount = 0;
    for (const entry of directory) {
      directoryById.set(String(entry.lmsTeacherId || "").trim(), entry);
      if (entry.isActive === 1) activeDirectoryCount++;
    }

    const rawLinks = adminCenterRepo.listTeacherIdentityLinks(centerCode);
    const links: AdminTeacherIdentityLinkDto[] = rawLinks.map((link) =>
      enrichLinkDto(link, directoryById)
    );

    return NextResponse.json(
      {
        success: true,
        centerCode,
        directoryCount: directory.length,
        activeDirectoryCount,
        links,
      },
      {
        status: 200,
        headers: { "Cache-Control": "no-store" },
      }
    );
  } catch (err: unknown) {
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
  const denied = validateLocalRequest(req);
  if (denied) return denied;

  try {
    const parsedBody = await parseJsonPlainObjectBody(req);
    if (!parsedBody.ok) return parsedBody.response;
    const body = parsedBody.body;

    const centerResolved = resolveCenterCode(body.centerCode);
    if (!centerResolved.ok) return centerResolved.response;
    const { centerCode } = centerResolved;

    if (typeof body.exactNameTones !== "string") {
      return NextResponse.json(
        {
          success: false,
          code: "INVALID_EXACT_NAME_TONES",
          error: "exactNameTones phải là chuỗi họ tên có dấu hợp lệ.",
        },
        { status: 400 }
      );
    }
    const exactNameTones = normalizeVietnameseNamePreserveTones(
      body.exactNameTones
    );
    if (!exactNameTones) {
      return NextResponse.json(
        {
          success: false,
          code: "MISSING_EXACT_NAME_TONES",
          error: "Thiếu exactNameTones để xác nhận liên kết giáo viên.",
        },
        { status: 400 }
      );
    }

    if (typeof body.lmsTeacherId !== "string" || !body.lmsTeacherId.trim()) {
      return NextResponse.json(
        {
          success: false,
          code: "MISSING_LMS_TEACHER_ID",
          error: "Thiếu lmsTeacherId hợp lệ để xác nhận liên kết giáo viên.",
        },
        { status: 400 }
      );
    }
    const lmsTeacherId = body.lmsTeacherId.trim();

    if (
      body.confirmedBy !== undefined &&
      body.confirmedBy !== null &&
      typeof body.confirmedBy !== "string"
    ) {
      return NextResponse.json(
        {
          success: false,
          code: "INVALID_CONFIRMED_BY",
          error: "confirmedBy phải là chuỗi hợp lệ.",
        },
        { status: 400 }
      );
    }
    const confirmedBy =
      typeof body.confirmedBy === "string" && body.confirmedBy.trim()
        ? body.confirmedBy.trim().slice(0, 100)
        : "local-admin";

    const savedLink = adminCenterRepo.confirmTeacherIdentityLink(
      centerCode,
      exactNameTones,
      lmsTeacherId,
      confirmedBy
    );

    const directory = adminCenterRepo.listTeacherDirectory(centerCode);
    const directoryById = new Map<string, AdminTeacherDirectoryRecord>();
    for (const entry of directory) {
      directoryById.set(String(entry.lmsTeacherId || "").trim(), entry);
    }

    return NextResponse.json(
      {
        success: true,
        centerCode,
        link: enrichLinkDto(savedLink, directoryById),
      },
      {
        status: 200,
        headers: { "Cache-Control": "no-store" },
      }
    );
  } catch (err: unknown) {
    const safeMsg = sanitizeErrorMessage(err);
    if (safeMsg.includes("Không tìm thấy giáo viên")) {
      return NextResponse.json(
        {
          success: false,
          code: "TEACHER_NOT_IN_DIRECTORY",
          error: safeMsg,
        },
        { status: 409 }
      );
    }
    if (safeMsg.includes("đang ngừng hoạt động")) {
      return NextResponse.json(
        {
          success: false,
          code: "TEACHER_INACTIVE",
          error: safeMsg,
        },
        { status: 409 }
      );
    }
    if (safeMsg.includes("trùng họ tên")) {
      return NextResponse.json(
        {
          success: false,
          code: "DUPLICATE_ACTIVE_NAME",
          error: safeMsg,
        },
        { status: 409 }
      );
    }
    if (
      safeMsg.includes("không khớp chính xác") ||
      safeMsg.includes("Thiếu ")
    ) {
      return NextResponse.json(
        {
          success: false,
          code: "INVALID_LINK_CONFIRMATION",
          error: safeMsg,
        },
        { status: 400 }
      );
    }
    return NextResponse.json(
      {
        success: false,
        error: safeMsg,
      },
      { status: 500 }
    );
  }
}

export async function DELETE(req: Request) {
  const denied = validateLocalRequest(req);
  if (denied) return denied;

  try {
    const parsedBody = await parseJsonPlainObjectBody(req);
    if (!parsedBody.ok) return parsedBody.response;
    const body = parsedBody.body;

    const centerResolved = resolveCenterCode(body.centerCode);
    if (!centerResolved.ok) return centerResolved.response;
    const { centerCode } = centerResolved;

    if (typeof body.exactNameTones !== "string") {
      return NextResponse.json(
        {
          success: false,
          code: "INVALID_EXACT_NAME_TONES",
          error: "exactNameTones phải là chuỗi họ tên có dấu hợp lệ.",
        },
        { status: 400 }
      );
    }
    const exactNameTones = normalizeVietnameseNamePreserveTones(
      body.exactNameTones
    );
    if (!exactNameTones) {
      return NextResponse.json(
        {
          success: false,
          code: "MISSING_EXACT_NAME_TONES",
          error: "Thiếu exactNameTones để hủy liên kết giáo viên.",
        },
        { status: 400 }
      );
    }

    if (
      body.reason !== undefined &&
      body.reason !== null &&
      typeof body.reason !== "string"
    ) {
      return NextResponse.json(
        {
          success: false,
          code: "INVALID_REASON",
          error: "reason phải là chuỗi hợp lệ.",
        },
        { status: 400 }
      );
    }
    const reason =
      typeof body.reason === "string" && body.reason.trim()
        ? body.reason.trim().slice(0, 120)
        : "MANUAL_INVALIDATION";

    const invalidated = adminCenterRepo.invalidateTeacherIdentityLink(
      centerCode,
      exactNameTones,
      reason
    );

    if (!invalidated) {
      return NextResponse.json(
        {
          success: false,
          code: "LINK_NOT_FOUND",
          error: `Không tìm thấy liên kết giáo viên cho '${exactNameTones}' tại cơ sở ${centerCode}.`,
        },
        { status: 404 }
      );
    }

    const directory = adminCenterRepo.listTeacherDirectory(centerCode);
    const directoryById = new Map<string, AdminTeacherDirectoryRecord>();
    for (const entry of directory) {
      directoryById.set(String(entry.lmsTeacherId || "").trim(), entry);
    }

    return NextResponse.json(
      {
        success: true,
        centerCode,
        link: enrichLinkDto(invalidated, directoryById),
      },
      {
        status: 200,
        headers: { "Cache-Control": "no-store" },
      }
    );
  } catch (err: unknown) {
    return NextResponse.json(
      {
        success: false,
        error: sanitizeErrorMessage(err),
      },
      { status: 500 }
    );
  }
}
