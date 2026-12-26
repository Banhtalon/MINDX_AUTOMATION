import { NextResponse } from "next/server";
import { listClasses } from "@/lib/classes/class-directory";
import {
  googleFormRepo,
  toGoogleFormMappingDto,
  toGoogleFormProfileDto,
} from "@/lib/db/sqlite";
import { checkOutboundDispatchGuard } from "@/lib/db/sqlite-backup";
import { parseAndValidateGoogleFormUrl } from "@/lib/google-form/idempotency";
import {
  parseJsonPlainObjectBody,
  validateLocalRequest,
} from "@/lib/security/local-guard";
import { sanitizeErrorMessage } from "@/lib/security/secret-redactor";

export const dynamic = "force-dynamic";

const NO_STORE_HEADERS = {
  "Cache-Control": "no-store",
};

function getSuggestedClassCodes(): string[] {
  try {
    const items = listClasses({ scope: "running" });
    const out: string[] = [];
    const seen = new Set<string>();
    for (const item of items) {
      const code = String(item?.classCode || item?.classId || "")
        .normalize("NFKC")
        .trim()
        .toUpperCase();
      if (!code || seen.has(code)) continue;
      seen.add(code);
      out.push(code);
    }
    return out.slice(0, 60);
  } catch {
    return [];
  }
}

export async function GET(req: Request) {
  const localErr = validateLocalRequest(req);
  if (localErr) {
    localErr.headers.set("Cache-Control", "no-store");
    return localErr;
  }

  try {
    const url = new URL(req.url);
    const profileKeyParam = url.searchParams.get("profileKey")?.trim() || undefined;
    const activeRecord = googleFormRepo.getActiveProfile(profileKeyParam);
    const profiles = googleFormRepo.listProfiles().map(toGoogleFormProfileDto);
    const profile = activeRecord ? toGoogleFormProfileDto(activeRecord) : (profiles[0] ?? null);
    const mappings = profile
      ? googleFormRepo
          .listMappings(profile.id, profile.configVersion)
          .map(toGoogleFormMappingDto)
      : [];
    const suggestedClasses = getSuggestedClassCodes();
    const guard = checkOutboundDispatchGuard();

    return NextResponse.json(
      {
        success: true,
        profile,
        profiles,
        mappings,
        suggestedClasses,
        outboundGuardStatus: guard.status,
        outboundGuardLocked: !guard.allowed,
        outboundGuardReason: guard.reason,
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

export async function PUT(req: Request) {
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
    let profileId: number | undefined;
    if (body.profileId !== undefined && body.profileId !== null) {
      if (
        typeof body.profileId !== "number" ||
        !Number.isInteger(body.profileId) ||
        body.profileId < 1
      ) {
        return NextResponse.json(
          { success: false, error: "profileId phải là số nguyên dương hợp lệ." },
          { status: 400, headers: NO_STORE_HEADERS }
        );
      }
      profileId = body.profileId;
    }

    if (typeof body.formUrl !== "string") {
      return NextResponse.json(
        { success: false, error: "Trường formUrl phải là chuỗi ký tự (có thể để trống)." },
        { status: 400, headers: NO_STORE_HEADERS }
      );
    }

    const rawFormUrl = body.formUrl.trim();
    let canonicalFormUrl = "";
    let extractedFormId = "";

    if (rawFormUrl.length > 0) {
      const allowLocalTestOrigin = process.env.MINDX_GOOGLE_FORM_ALLOW_LOCAL_TEST === "1";
      const urlCheck = parseAndValidateGoogleFormUrl(rawFormUrl, {
        allowLocalTestOrigin,
      });
      if (!urlCheck.ok) {
        return NextResponse.json(
          {
            success: false,
            code: urlCheck.code,
            error: urlCheck.error,
          },
          { status: 400, headers: NO_STORE_HEADERS }
        );
      }
      canonicalFormUrl = urlCheck.canonicalUrl;
      extractedFormId = urlCheck.formId;
    }

    let campusAutoMap: Record<string, string> | undefined;
    if (body.campusAutoMap !== undefined) {
      if (
        !body.campusAutoMap ||
        typeof body.campusAutoMap !== "object" ||
        Array.isArray(body.campusAutoMap)
      ) {
        return NextResponse.json(
          {
            success: false,
            error: "campusAutoMap phải là object ánh xạ mã cơ sở -> tên cơ sở.",
          },
          { status: 400, headers: NO_STORE_HEADERS }
        );
      }
      const cleanedMap: Record<string, string> = {};
      for (const [k, v] of Object.entries(body.campusAutoMap as Record<string, unknown>)) {
        const key = String(k || "").trim().toUpperCase();
        const val = typeof v === "string" ? v.trim() : "";
        if (!key) continue;
        if (!val) {
          return NextResponse.json(
            {
              success: false,
              error: `Giá trị tên cơ sở cho tiền tố '${key}' không được để trống.`,
            },
            { status: 400, headers: NO_STORE_HEADERS }
          );
        }
        cleanedMap[key] = val;
      }
      campusAutoMap = cleanedMap;
    }

    const saved = googleFormRepo.saveProfile({
      id: profileId,
      profileKey: typeof body.profileKey === "string" ? body.profileKey.trim() || undefined : undefined,
      label: typeof body.label === "string" ? body.label : undefined,
      formId: extractedFormId,
      formUrl: canonicalFormUrl,
      studentNameQuestion:
        typeof body.studentNameQuestion === "string" ? body.studentNameQuestion : undefined,
      classCodeQuestion:
        typeof body.classCodeQuestion === "string" ? body.classCodeQuestion : undefined,
      campusAutoMap,
    });

    const profileDto = toGoogleFormProfileDto(saved.profile);
    const mappings = googleFormRepo
      .listMappings(profileDto.id, profileDto.configVersion)
      .map(toGoogleFormMappingDto);

    return NextResponse.json(
      {
        success: true,
        profile: profileDto,
        versionBumped: saved.versionBumped,
        mappings,
      },
      { headers: NO_STORE_HEADERS }
    );
  } catch (err) {
    return NextResponse.json(
      {
        success: false,
        error: sanitizeErrorMessage(err),
      },
      { status: 400, headers: NO_STORE_HEADERS }
    );
  }
}
