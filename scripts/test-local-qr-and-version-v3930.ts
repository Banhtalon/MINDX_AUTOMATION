/**
 * MINDX AUTOMATION BOT — REGRESSION SUITE (v3.9.30):
 * - P1-8: 100% Local Offline QR Code generation (ZERO outbound `api.qrserver.com` requests)
 * - P3-1: Single-source UI & package version consistency (`3.9.30` / `v3.9.30`)
 *
 * 100% read-only / isolated — never touches `data/` or `next-env.d.ts`.
 */

import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import React from "react";
import ReactDOMServer from "react-dom/server";

function walkFiles(dirPath: string): string[] {
  const out: string[] = [];
  for (const entry of fs.readdirSync(dirPath, { withFileTypes: true })) {
    const full = path.join(dirPath, entry.name);
    if (entry.isDirectory()) {
      out.push(...walkFiles(full));
    } else if (entry.isFile()) {
      out.push(full);
    }
  }
  return out;
}

async function main() {
  console.log("=== [v3.9.30] TEST LOCAL OFFLINE QR CODE (P1-8) & UNIFIED VERSION LABEL (P3-1) ===");

  const repoRoot = process.cwd();
  const { generateLocalQrSvgDataUrl, LocalQrCode } = await import(
    "../src/components/local-qr-code"
  );
  const { APP_VERSION, APP_VERSION_LABEL } = await import("../src/lib/app-version");

  // =========================================================================
  // [P1-8] Local Offline QR Code — 0 outbound fetch calls + valid SVG data URL
  // =========================================================================
  console.log("\n[P1-8] Kiểm tra sinh mã QR SVG cục bộ 100% offline (chặn toàn bộ globalThis.fetch)...");
  const origFetch = globalThis.fetch;
  let fetchAttempts = 0;
  (globalThis as any).fetch = async () => {
    fetchAttempts++;
    throw new Error("Outbound network forbidden");
  };

  try {
    const fake64HexToken =
      "a1b2c3d4e5f60718293a4b5c6d7e8f90a1b2c3d4e5f60718293a4b5c6d7e8f90";
    assert.strictEqual(fake64HexToken.length, 64);
    const tunnelUrl = `https://bright-forest-demo-1234.trycloudflare.com/portal?class=VT-C4K-GI34&token=${fake64HexToken}`;

    const dataUrl180 = await generateLocalQrSvgDataUrl(tunnelUrl, 180);
    const dataUrl150 = await generateLocalQrSvgDataUrl(tunnelUrl, 150);
    const emptyUrl = await generateLocalQrSvgDataUrl("   ", 160);

    assert.strictEqual(fetchAttempts, 0, "[P1-8] Local QR generation must make 0 fetch() calls!");
    assert.strictEqual(emptyUrl, "", "[P1-8] Empty value must return empty string");

    for (const [label, url] of [
      ["size=180", dataUrl180],
      ["size=150", dataUrl150],
    ] as const) {
      assert.ok(
        url.startsWith("data:image/svg+xml;charset=utf-8,"),
        `[P1-8 ${label}] Must return data:image/svg+xml;charset=utf-8,... URI`
      );
      const decodedSvg = decodeURIComponent(
        url.slice("data:image/svg+xml;charset=utf-8,".length)
      );
      assert.ok(decodedSvg.includes("<svg"), `[P1-8 ${label}] Decoded SVG must contain <svg`);
      assert.ok(decodedSvg.includes("</svg>"), `[P1-8 ${label}] Decoded SVG must close </svg>`);
      assert.ok(
        /<path\b[^>]*\bd="[^"]{40,}"/i.test(decodedSvg),
        `[P1-8 ${label}] Decoded SVG must contain non-empty QR <path d="..."> modules`
      );
      assert.ok(
        decodedSvg.toLowerCase().includes("#0f172a") &&
          decodedSvg.toLowerCase().includes("#ffffff"),
        `[P1-8 ${label}] SVG must preserve high-contrast MindX dark/light palette`
      );
      assert.strictEqual(
        /qrserver/i.test(decodedSvg),
        false,
        `[P1-8 ${label}] Decoded SVG must NEVER mention qrserver`
      );
    }

    // Verify SSR rendering of LocalQrCode component (zero dangerouslySetInnerHTML, zero external URL)
    const ssrHtml = ReactDOMServer.renderToStaticMarkup(
      React.createElement(LocalQrCode, {
        value: tunnelUrl,
        size: 180,
        alt: "Mã QR nộp bài lớp VT-C4K-GI34",
        className: "w-36 h-36 rounded-xl border-2 border-[#0f172a] bg-white p-1.5 shrink-0",
        "data-testid": "local-qr-test",
      })
    );
    assert.ok(ssrHtml.includes('data-testid="local-qr-test"'), "[P1-8 SSR] Must render testid");
    assert.strictEqual(/qrserver|https?:\/\//i.test(ssrHtml), false, "[P1-8 SSR] Must contain zero external URLs");
    assert.strictEqual(fetchAttempts, 0, "[P1-8 SSR] SSR must trigger 0 fetch() calls");
  } finally {
    (globalThis as any).fetch = origFetch;
  }

  // Verify ZERO occurrences of `qrserver` anywhere in `src/`
  const srcDir = path.join(repoRoot, "src");
  const allSrcFiles = walkFiles(srcDir);
  const qrserverHits: string[] = [];
  for (const f of allSrcFiles) {
    const content = fs.readFileSync(f, "utf8");
    if (/qrserver/i.test(content)) {
      qrserverHits.push(path.relative(repoRoot, f));
    }
  }
  assert.deepStrictEqual(
    qrserverHits,
    [],
    `[P1-8] ZERO occurrences of 'qrserver' allowed in src/, found: ${qrserverHits.join(", ")}`
  );

  // Verify LocalQrCode does NOT use dangerouslySetInnerHTML or <canvas>
  const localQrSrc = fs.readFileSync(
    path.join(repoRoot, "src", "components", "local-qr-code.tsx"),
    "utf8"
  );
  assert.strictEqual(
    localQrSrc.includes("dangerouslySetInnerHTML"),
    false,
    "[P1-8] local-qr-code.tsx must NOT use dangerouslySetInnerHTML"
  );
  assert.strictEqual(
    /<canvas\b/i.test(localQrSrc),
    false,
    "[P1-8] local-qr-code.tsx must NOT depend on <canvas>"
  );

  // Verify ToolsDrawer & DemoPrepView both wire LocalQrCode
  const toolsDrawerSrc = fs.readFileSync(
    path.join(repoRoot, "src", "components", "final-project", "ToolsDrawer.tsx"),
    "utf8"
  );
  const demoPrepSrc = fs.readFileSync(
    path.join(repoRoot, "src", "components", "demo-day", "DemoPrepView.tsx"),
    "utf8"
  );
  assert.ok(
    toolsDrawerSrc.includes("<LocalQrCode"),
    "[P1-8] ToolsDrawer.tsx must render <LocalQrCode />"
  );
  assert.ok(
    demoPrepSrc.includes("<LocalQrCode"),
    "[P1-8] DemoPrepView.tsx must render <LocalQrCode />"
  );
  console.log("  -> PASS [P1-8]: 100% offline local QR SVG verified (0 fetch, 0 qrserver in src/).");

  // =========================================================================
  // [P3-1] Single-Source UI & Package Version Consistency (dynamic parity + >= 3.9.31)
  // =========================================================================
  console.log("\n[P3-1] Kiểm tra đồng bộ phiên bản duy nhất (package.json, package-lock.json, app-version.ts, layout.tsx, top-navbar.tsx)...");
  const pkgJson = JSON.parse(fs.readFileSync(path.join(repoRoot, "package.json"), "utf8"));
  const lockJson = JSON.parse(fs.readFileSync(path.join(repoRoot, "package-lock.json"), "utf8"));

  const expectedVersion = String(pkgJson.version || "").trim();
  assert.match(
    expectedVersion,
    /^3\.9\.\d+$/,
    `[P3-1] package.json version must match ^3.9.\\d+$, got: ${expectedVersion}`
  );
  assert.ok(
    Number(expectedVersion.split(".")[2]) >= 31,
    `[P3-1] package.json patch version must be >= 31 (release >= 3.9.31), got: ${expectedVersion}`
  );
  assert.strictEqual(
    lockJson.version,
    expectedVersion,
    `[P3-1] package-lock.json root version must match package.json (${expectedVersion})`
  );
  assert.strictEqual(
    lockJson.packages?.[""]?.version,
    expectedVersion,
    `[P3-1] package-lock.json packages[""].version must match package.json (${expectedVersion})`
  );
  assert.strictEqual(
    APP_VERSION,
    expectedVersion,
    `[P3-1] APP_VERSION must equal package.json version (${expectedVersion})`
  );
  assert.strictEqual(
    APP_VERSION_LABEL,
    `v${expectedVersion}`,
    `[P3-1] APP_VERSION_LABEL must equal v${expectedVersion}`
  );

  const layoutSrc = fs.readFileSync(path.join(repoRoot, "src", "app", "layout.tsx"), "utf8");
  const topNavbarSrc = fs.readFileSync(
    path.join(repoRoot, "src", "components", "top-navbar.tsx"),
    "utf8"
  );

  assert.ok(
    layoutSrc.includes('@/lib/app-version') && layoutSrc.includes("APP_VERSION_LABEL"),
    "[P3-1] layout.tsx must import and use APP_VERSION_LABEL from @/lib/app-version"
  );
  assert.ok(
    layoutSrc.includes("MindX Automation Bot (${APP_VERSION_LABEL})"),
    "[P3-1] layout.tsx metadata.title must use APP_VERSION_LABEL"
  );
  assert.ok(
    layoutSrc.includes("MindX Automation Bot {APP_VERSION_LABEL} • Local Workspace (127.0.0.1)"),
    "[P3-1] layout.tsx footer must use APP_VERSION_LABEL"
  );
  assert.strictEqual(
    /v3\.9\.0\b/.test(layoutSrc),
    false,
    "[P3-1] layout.tsx must contain ZERO hardcoded v3.9.0 strings"
  );

  assert.ok(
    topNavbarSrc.includes('@/lib/app-version') && topNavbarSrc.includes("APP_VERSION_LABEL"),
    "[P3-1] top-navbar.tsx must import and use APP_VERSION_LABEL from @/lib/app-version"
  );
  assert.ok(
    topNavbarSrc.includes("MindX Bot {APP_VERSION_LABEL}"),
    "[P3-1] top-navbar.tsx brand text must render MindX Bot {APP_VERSION_LABEL}"
  );
  assert.strictEqual(
    /v3\.9\.0\b/.test(topNavbarSrc),
    false,
    "[P3-1] top-navbar.tsx must contain ZERO hardcoded v3.9.0 strings"
  );

  console.log(`  -> PASS [P3-1]: Single-source version ${APP_VERSION_LABEL} verified across package.json, package-lock.json, layout.tsx & top-navbar.tsx.`);
  console.log(`\n✅ ALL LOCAL QR (P1-8) & UNIFIED VERSION LABEL (P3-1, ${APP_VERSION_LABEL}) TESTS PASSED!`);
}

main().catch((err) => {
  console.error("❌ TEST FAILED:", err);
  process.exit(1);
});
