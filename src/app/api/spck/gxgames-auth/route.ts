import { NextResponse } from "next/server";
import { detectLocalGameMakerToolchain } from "@/lib/gxgames/gamemaker-packager";
import {
  clearGxGamesAuth,
  getActiveGxGamesSecretValues,
  getPublicGxGamesAuthStatus,
  setSelectedGxGamesStudio,
  startInteractiveOAuthLogin,
  updateCachedGxGamesStudios,
} from "@/lib/gxgames/gxgames-auth";
import { gxGamesApiClient } from "@/lib/gxgames/gxgames-client";
import { validateLocalRequest } from "@/lib/security/local-guard";
import { redactSecrets } from "@/lib/security/secret-redactor";

function buildSafeStatusResponse() {
  const auth = getPublicGxGamesAuthStatus();
  const toolchain = detectLocalGameMakerToolchain();
  return {
    authenticated: auth.authenticated,
    profileName: auth.profileName,
    selectedStudioId: auth.selectedStudioId,
    selectedStudioName: auth.selectedStudioName,
    studios: auth.studios,
    loginInProgress: auth.loginInProgress,
    runtimeInstalled: toolchain.installed,
    runtimeVersion: toolchain.runtimeVersion || undefined,
    runtimeError: toolchain.installed ? undefined : toolchain.reason,
  };
}

export async function GET(req: Request) {
  const guard = validateLocalRequest(req);
  if (guard) return guard;

  try {
    const url = new URL(req.url);
    const refreshStudios = url.searchParams.get("refreshStudios") === "1";

    if (refreshStudios && getPublicGxGamesAuthStatus().authenticated) {
      try {
        const [studios, profile] = await Promise.all([
          gxGamesApiClient.getUserStudios(),
          gxGamesApiClient.getProfile().catch(() => null),
        ]);
        const profileName =
          profile?.displayName || profile?.username || profile?.name || profile?.email;
        updateCachedGxGamesStudios(studios, profileName);
      } catch (err) {
        return NextResponse.json({
          success: true,
          status: buildSafeStatusResponse(),
          warning: redactSecrets(err, getActiveGxGamesSecretValues()),
        });
      }
    }

    return NextResponse.json({
      success: true,
      status: buildSafeStatusResponse(),
    });
  } catch (err) {
    return NextResponse.json(
      {
        success: false,
        error: redactSecrets(err, getActiveGxGamesSecretValues()),
      },
      { status: 500 }
    );
  }
}

export async function POST(req: Request) {
  const guard = validateLocalRequest(req);
  if (guard) return guard;

  try {
    const rawBody = await req.json().catch(() => null);
    if (!rawBody || typeof rawBody !== "object" || Array.isArray(rawBody)) {
      return NextResponse.json(
        { success: false, error: "Nội dung yêu cầu JSON không hợp lệ." },
        { status: 400 }
      );
    }
    const body = rawBody as {
      action?: string;
      studioId?: string;
      studioName?: string;
    };
    const action = String(body?.action || "").trim();

    if (action === "start_login") {
      const loginInfo = await startInteractiveOAuthLogin();
      return NextResponse.json({
        success: true,
        authorizeUrl: loginInfo.authorizeUrl,
        loginSessionId: loginInfo.loginSessionId,
        status: buildSafeStatusResponse(),
      });
    }

    if (action === "select_studio") {
      const studioId = String(body?.studioId || "").trim();
      const studioName = String(body?.studioName || "").trim() || undefined;
      if (!studioId) {
        return NextResponse.json(
          { success: false, error: "Vui lòng chọn Studio GX.games hợp lệ." },
          { status: 400 }
        );
      }
      setSelectedGxGamesStudio(studioId, studioName);
      return NextResponse.json({
        success: true,
        status: buildSafeStatusResponse(),
      });
    }

    if (action === "refresh_studios") {
      const [studios, profile] = await Promise.all([
        gxGamesApiClient.getUserStudios(),
        gxGamesApiClient.getProfile().catch(() => null),
      ]);
      const profileName =
        profile?.displayName || profile?.username || profile?.name || profile?.email;
      updateCachedGxGamesStudios(studios, profileName);
      return NextResponse.json({
        success: true,
        status: buildSafeStatusResponse(),
      });
    }

    if (action === "logout") {
      clearGxGamesAuth();
      return NextResponse.json({
        success: true,
        status: buildSafeStatusResponse(),
      });
    }

    return NextResponse.json(
      { success: false, error: `Thao tác GX.games không hợp lệ: '${action}'.` },
      { status: 400 }
    );
  } catch (err) {
    const safeMsg = redactSecrets(err, getActiveGxGamesSecretValues());
    const isClientErr =
      safeMsg.includes("Chưa đăng nhập") ||
      safeMsg.includes("không hợp lệ") ||
      safeMsg.includes("không được để trống");
    return NextResponse.json(
      {
        success: false,
        error: safeMsg,
      },
      { status: isClientErr ? 400 : 500 }
    );
  }
}
