import pkg from "../../package.json";

export const APP_VERSION: string = String(pkg.version || "").trim() || "0.0.0";
export const APP_VERSION_LABEL = `v${APP_VERSION}`;
