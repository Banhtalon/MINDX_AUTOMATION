import { NextResponse } from "next/server";
import { listClasses } from "@/lib/classes/class-directory";
import {
  adminCenterRepo,
  googleFormRepo,
  toGoogleFormMappingDto,
  toGoogleFormProfileDto,
} from "@/lib/db/sqlite";
import { checkOutboundDispatchGuard } from "@/lib/db/sqlite-backup";
import { parseAndValidateGoogleFormUrl } from "@/lib/google-form/idempotency";
import type {
  GoogleFormSuggestedClassDto,
  GoogleFormTeacherClassGroupDto,
} from "@/lib/google-form/types";
import {
  parseJsonPlainObjectBody,
  validateLocalRequest,
} from "@/lib/security/local-guard";
import { sanitizeErrorMessage } from "@/lib/security/secret-redactor";

export const dynamic = "force-dynamic";

const NO_STORE_HEADERS = {
  "Cache-Control": "no-store",
};

function getSuggestedClassesInfo(): {
  suggestedClasses: string[];
  suggestedClassDetails: GoogleFormSuggestedClassDto[];
} {
  try {
    const items = listClasses({ scope: "running" });
    const suggestedClasses: string[] = [];
    const suggestedClassDetails: GoogleFormSuggestedClassDto[] = [];
    const seen = new Set<string>();
    for (const item of items) {
      const code = String(item?.classCode || item?.classId || "")
        .normalize("NFKC")
        .trim()
        .toUpperCase();
      if (!code || seen.has(code)) continue;
      seen.add(code);
      suggestedClasses.push(code);
      suggestedClassDetails.push({
        classCode: code,
        ...(item.className ? { className: item.className } : {}),
        ...(item.courseName ? { courseName: item.courseName } : {}),
        ...(item.teacherRole ? { teacherRole: item.teacherRole } : {}),
        isSubstitute: Boolean(item.isSubstitute),
        isMakeup: code.endsWith("-HB"),
      });
    }
    return {
      suggestedClasses: suggestedClasses.slice(0, 30),
      suggestedClassDetails: suggestedClassDetails.slice(0, 30),
    };
  } catch {
    return { suggestedClasses: [], suggestedClassDetails: [] };
  }
}

function getAdminTeacherClassGroups(): GoogleFormTeacherClassGroupDto[] {
  try {
    const rows = adminCenterRepo.listClasses({ includeMakeup: true });
    const byTeacher = new Map<string, { displayName: string; codes: Set<string> }>();
    const ignored = new Set(["-", "—", "–", "n/a", "none", "chưa có", "chưa phân công"]);
    const inactiveStatuses = new Set(["FINISHED", "CANCELLED", "CLOSED", "COMPLETED"]);
    for (const r of rows) {
      const code = String(r?.classCode || "").normalize("NFKC").trim().toUpperCase();
      if (!code) continue;
      if (inactiveStatuses.has(String(r?.status || "").trim().toUpperCase())) continue;
      const teacherRawList = [r?.mainTeacher, r?.assistantTeacher]
        .flatMap((v) => String(v || "").split(/[,;/]+/))
        .map((v) => v.normalize("NFC").trim())
        .filter((v) => v.length >= 2 && !ignored.has(v.toLowerCase()));
      for (const teacher of teacherRawList) {
        const key = teacher.toLowerCase();
        let entry = byTeacher.get(key);
        if (!entry) {
          entry = { displayName: teacher, codes: new Set<string>() };
          byTeacher.set(key, entry);
        }
        entry.codes.add(code);
      }
    }
    return Array.from(byTeacher.values())
      .map((e) => ({
        teacherName: e.displayName,
        classCodes: Array.from(e.codes).sort(),
      }))
      .sort((a, b) => a.teacherName.localeCompare(b.teacherName, "vi"))
      .slice(0, 100);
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
    const rawProfileId = url.searchParams.get("profileId")?.trim() || "";
    const profileKeyParam = url.searchParams.get("profileKey")?.trim() || undefined;
    let activeRecord =
      rawProfileId && /^\d+$/.test(rawProfileId)
        ? googleFormRepo.getProfileById(Number(rawProfileId))
        : undefined;
    if (!activeRecord) {
      activeRecord = googleFormRepo.getActiveProfile(profileKeyParam);
    }
    const profiles = googleFormRepo.listProfiles().map(toGoogleFormProfileDto);
    const profile = activeRecord ? toGoogleFormProfileDto(activeRecord) : (profiles[0] ?? null);
    const mappings = profile
      ? googleFormRepo
          .listMappings(profile.id, profile.configVersion)
          .map(toGoogleFormMappingDto)
      : [];
    const { suggestedClasses, suggestedClassDetails } = getSuggestedClassesInfo();
    const teacherClassGroups = getAdminTeacherClassGroups();
    const guard = checkOutboundDispatchGuard();

    return NextResponse.json(
      {
        success: true,
        profile,
        profiles,
        mappings,
        suggestedClasses,
        suggestedClassDetails,
        teacherClassGroups,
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
    let rawAction = "";
    if (body.action !== undefined && body.action !== null) {
      if (typeof body.action !== "string") {
        return NextResponse.json(
          { success: false, error: "Trường action phải là chuỗi ký tự hợp lệ." },
          { status: 400, headers: NO_STORE_HEADERS }
        );
      }
      rawAction = body.action.trim().toUpperCase();
      if (
        rawAction !== "" &&
        rawAction !== "ACTIVATE_PROFILE" &&
        rawAction !== "CREATE_PROFILE"
      ) {
        return NextResponse.json(
          {
            success: false,
            error: `Hành động '${rawAction}' không được hỗ trợ trên /api/google-form/config.`,
          },
          { status: 400, headers: NO_STORE_HEADERS }
        );
      }
    }

    if (rawAction === "ACTIVATE_PROFILE") {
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
      if (!googleFormRepo.getProfileById(body.profileId)) {
        return NextResponse.json(
          {
            success: false,
            error: `Không tìm thấy hồ sơ Google Form id=${body.profileId}.`,
          },
          { status: 404, headers: NO_STORE_HEADERS }
        );
      }
      const activated = googleFormRepo.setActiveProfile(body.profileId);
      const profileDto = toGoogleFormProfileDto(activated);
      const profiles = googleFormRepo.listProfiles().map(toGoogleFormProfileDto);
      const mappings = googleFormRepo
        .listMappings(profileDto.id, profileDto.configVersion)
        .map(toGoogleFormMappingDto);
      return NextResponse.json(
        {
          success: true,
          profile: profileDto,
          profiles,
          mappings,
        },
        { headers: NO_STORE_HEADERS }
      );
    }

    if (rawAction === "CREATE_PROFILE") {
      const rawLabel = typeof body.label === "string" ? body.label : "";
      const label = rawLabel.replace(/[\x00-\x1F\x7F]+/g, " ").replace(/\s+/g, " ").trim();
      if (!label) {
        return NextResponse.json(
          { success: false, error: "Vui lòng nhập tên hồ sơ Google Form mới hợp lệ." },
          { status: 400, headers: NO_STORE_HEADERS }
        );
      }
      if (body.setActive !== undefined && typeof body.setActive !== "boolean") {
        return NextResponse.json(
          { success: false, error: "Trường setActive phải là kiểu boolean." },
          { status: 400, headers: NO_STORE_HEADERS }
        );
      }
      const created = googleFormRepo.createProfile({
        label,
        profileKey:
          typeof body.profileKey === "string" && body.profileKey.trim()
            ? body.profileKey.trim()
            : undefined,
        setActive: body.setActive !== false,
      });
      const profileDto = toGoogleFormProfileDto(created);
      const profiles = googleFormRepo.listProfiles().map(toGoogleFormProfileDto);
      const mappings = googleFormRepo
        .listMappings(profileDto.id, profileDto.configVersion)
        .map(toGoogleFormMappingDto);
      return NextResponse.json(
        {
          success: true,
          profile: profileDto,
          profiles,
          mappings,
        },
        { headers: NO_STORE_HEADERS }
      );
    }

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
      if (!googleFormRepo.getProfileById(body.profileId)) {
        return NextResponse.json(
          {
            success: false,
            error: `Không tìm thấy hồ sơ Google Form id=${body.profileId}.`,
          },
          { status: 404, headers: NO_STORE_HEADERS }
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
    const profiles = googleFormRepo.listProfiles().map(toGoogleFormProfileDto);
    const mappings = googleFormRepo
      .listMappings(profileDto.id, profileDto.configVersion)
      .map(toGoogleFormMappingDto);

    return NextResponse.json(
      {
        success: true,
        profile: profileDto,
        profiles,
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
