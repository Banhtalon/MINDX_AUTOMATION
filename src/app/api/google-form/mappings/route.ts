import { NextResponse } from "next/server";
import {
  googleFormRepo,
  toGoogleFormMappingDto,
  toGoogleFormProfileDto,
} from "@/lib/db/sqlite";
import { isGoogleFormFieldType } from "@/lib/google-form/types";
import {
  parseJsonPlainObjectBody,
  validateLocalRequest,
} from "@/lib/security/local-guard";
import { sanitizeErrorMessage } from "@/lib/security/secret-redactor";

export const dynamic = "force-dynamic";

const NO_STORE_HEADERS = {
  "Cache-Control": "no-store",
};

function resolveTargetProfile(rawProfileId?: unknown) {
  if (rawProfileId !== undefined && rawProfileId !== null && rawProfileId !== "") {
    const num = Number(rawProfileId);
    if (!Number.isInteger(num) || num < 1) {
      return { ok: false as const, error: "profileId phải là số nguyên dương hợp lệ." };
    }
    const found = googleFormRepo.getProfileById(num);
    if (!found) {
      return { ok: false as const, error: `Không tìm thấy cấu hình biểu mẫu id=${num}.` };
    }
    return { ok: true as const, profile: found };
  }
  const active = googleFormRepo.getActiveProfile();
  if (!active) {
    return { ok: false as const, error: "Chưa có cấu hình biểu mẫu Google Form hoạt động." };
  }
  return { ok: true as const, profile: active };
}

export async function GET(req: Request) {
  const localErr = validateLocalRequest(req);
  if (localErr) {
    localErr.headers.set("Cache-Control", "no-store");
    return localErr;
  }

  try {
    const url = new URL(req.url);
    const resolved = resolveTargetProfile(url.searchParams.get("profileId") ?? undefined);
    if (!resolved.ok) {
      return NextResponse.json(
        { success: false, error: resolved.error },
        { status: 400, headers: NO_STORE_HEADERS }
      );
    }

    const profile = toGoogleFormProfileDto(resolved.profile);
    const mappings = googleFormRepo
      .listMappings(profile.id, profile.configVersion)
      .map(toGoogleFormMappingDto);

    return NextResponse.json(
      {
        success: true,
        profile,
        mappings,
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

  const body = parsed.body;

  try {
    const resolved = resolveTargetProfile(body.profileId);
    if (!resolved.ok) {
      return NextResponse.json(
        { success: false, error: resolved.error },
        { status: 400, headers: NO_STORE_HEADERS }
      );
    }

    const question = typeof body.question === "string" ? body.question.trim() : "";
    if (!question) {
      return NextResponse.json(
        { success: false, error: "Tên câu hỏi (question) không được để trống." },
        { status: 400, headers: NO_STORE_HEADERS }
      );
    }

    if (!isGoogleFormFieldType(body.fieldType)) {
      return NextResponse.json(
        {
          success: false,
          error: "Loại trường (fieldType) phải là một trong: text, radio, select.",
        },
        { status: 400, headers: NO_STORE_HEADERS }
      );
    }

    const value = typeof body.value === "string" ? body.value.trim() : "";
    if (!value) {
      return NextResponse.json(
        { success: false, error: "Giá trị điền (value) không được để trống." },
        { status: 400, headers: NO_STORE_HEADERS }
      );
    }

    let sortOrder: number | undefined;
    if (body.sortOrder !== undefined && body.sortOrder !== null) {
      if (typeof body.sortOrder !== "number" || !Number.isFinite(body.sortOrder)) {
        return NextResponse.json(
          { success: false, error: "sortOrder phải là số hợp lệ." },
          { status: 400, headers: NO_STORE_HEADERS }
        );
      }
      sortOrder = Math.trunc(body.sortOrder);
    }

    const created = googleFormRepo.addMapping({
      profileId: resolved.profile.id,
      configVersion: resolved.profile.configVersion,
      question,
      fieldType: body.fieldType,
      value,
      sortOrder,
    });

    const mappings = googleFormRepo
      .listMappings(resolved.profile.id, resolved.profile.configVersion)
      .map(toGoogleFormMappingDto);

    return NextResponse.json(
      {
        success: true,
        mapping: toGoogleFormMappingDto(created),
        mappings,
      },
      { headers: NO_STORE_HEADERS }
    );
  } catch (err) {
    return NextResponse.json(
      { success: false, error: sanitizeErrorMessage(err) },
      { status: 400, headers: NO_STORE_HEADERS }
    );
  }
}

export async function DELETE(req: Request) {
  const localErr = validateLocalRequest(req);
  if (localErr) {
    localErr.headers.set("Cache-Control", "no-store");
    return localErr;
  }

  try {
    const url = new URL(req.url);
    const rawId = url.searchParams.get("id")?.trim() || "";
    const id = Number(rawId);
    if (!rawId || !/^\d+$/.test(rawId) || !Number.isInteger(id) || id < 1) {
      return NextResponse.json(
        { success: false, error: "Tham số ?id= phải là số nguyên dương hợp lệ." },
        { status: 400, headers: NO_STORE_HEADERS }
      );
    }

    const resolved = resolveTargetProfile(url.searchParams.get("profileId") ?? undefined);
    if (!resolved.ok) {
      return NextResponse.json(
        { success: false, error: resolved.error },
        { status: 400, headers: NO_STORE_HEADERS }
      );
    }

    const deleted = googleFormRepo.deleteMapping(id, resolved.profile.id);
    const mappings = googleFormRepo
      .listMappings(resolved.profile.id, resolved.profile.configVersion)
      .map(toGoogleFormMappingDto);

    return NextResponse.json(
      {
        success: true,
        deleted,
        mappings,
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
