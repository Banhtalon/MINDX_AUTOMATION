/**
 * KIỂM THỬ TOÀN DIỆN GIAO DIỆN NEO-BRUTALISM 10/10 TRANG + RESPONSIVE + /google-form (v3.9.66+)
 *
 * - Cô lập 100% trong `os.tmpdir()` (`MINDX_DATA_DIR`, `MINDX_DB_PATH`, `MINDX_CONFIG_DIR`,
 *   `MINDX_RUNNING_CLASSES_PATH`, `MINDX_PLAYWRIGHT_AUTH_DIR`, `MINDX_DISABLE_SCHEDULER=1`).
 * - Khởi chạy máy chủ Next.js thử nghiệm tại `127.0.0.1:3094`.
 * - Mở trình duyệt Headless Chromium quét đủ 10 route × 2 chế độ Sáng/Tối × 1280×800 & 1440×900:
 *   1. Kiểm tra `header.mindx-navbar` cao `<= 60px`, toàn bộ desktop nav links nằm trên ĐÚNG 1 hàng ngang (`Math.abs(rect.top - firstTop) <= 4`, `height <= 60px`), nút cuối cùng nằm trọn trong viewport (`rect.right <= innerWidth + 1`)
 *   2. Kiểm tra tab đang chọn (`mindx-nav-link-active`) tô Vàng Neo-Brutalism `#facc15` (`rgb(250, 204, 21)`) + viền đen & tương phản >= 4.5
 *   3. Kiểm tra 0 tràn ngang (`scrollWidth <= innerWidth + 1`)
 *   4. Kiểm tra `.mindx-hero`, `h1`/`h2`, `.neo-ws-card` / `.neo-section-card` đạt độ tương phản WCAG AA >= 4.5
 *   5. Kiểm tra responsive `< 1280px` (`1024×768` & `390×844` Sáng/Tối): desktop nav thu gọn sạch, `navbar-mobile-menu-toggle` hiển thị & bấm mở được menu đủ 8 mục, tràn ngang `<= 1px`
 *   6. Kiểm tra tương tác `/google-form` (Sáng/Tối): trạng thái rỗng/lỗi vẫn render sạch, `MappingConfigModal` đạt WCAG AA >= 4.5 & vừa khung hình không tràn, và 200 dòng học viên mô phỏng render mượt không tràn ngang
 *   7. Kiểm tra 0 `console.error` / 0 `pageerror`
 *   8. Chụp ảnh minh chứng sắc nét vào `MINDX_UI_SCREENSHOT_DIR` nếu được cung cấp.
 */

import assert from "node:assert/strict";
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { chromium, type Page } from "playwright";

function sleep(ms: number) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitForHttpReady(url: string, timeoutMs = 60000): Promise<void> {
  const start = Date.now();
  let lastErr = "";
  while (Date.now() - start < timeoutMs) {
    try {
      const res = await fetch(url);
      if (res.ok) return;
      lastErr = `HTTP ${res.status}`;
    } catch (err: unknown) {
      lastErr = err instanceof Error ? err.message : String(err);
    }
    await sleep(400);
  }
  throw new Error(`Hết thời gian chờ máy chủ kiểm thử tại ${url}: ${lastErr}`);
}

function killProcessTree(proc: ChildProcess | null) {
  if (!proc || !proc.pid) return;
  try {
    if (process.platform === "win32") {
      spawnSync("taskkill", ["/F", "/T", "/PID", String(proc.pid)], {
        stdio: "ignore",
      });
    } else {
      proc.kill("SIGKILL");
    }
  } catch {}
}

const ROUTES: Array<{
  path: string;
  name: string;
  label: string;
  expectNavHref: string | null;
}> = [
  { path: "/", name: "page1-dashboard", label: "Tổng quan", expectNavHref: "/" },
  {
    path: "/classroom-manager?classId=VT-C4K-PTA13&sessionNumber=6",
    name: "page2-classroom-manager",
    label: "Quản lý Giờ học",
    expectNavHref: "/classroom-manager",
  },
  {
    path: "/session-comments?classId=VT-C4K-PTA13",
    name: "page3-session-comments",
    label: "Nhận xét buổi học",
    expectNavHref: "/session-comments",
  },
  {
    path: "/homework-grader?classId=VT-C4K-PTA13",
    name: "page4-homework-grader",
    label: "Phiếu điểm & BTVN",
    expectNavHref: "/homework-grader",
  },
  {
    path: "/final-project?classId=VT-C4K-PTA13&sessionNumber=13",
    name: "page5-final-project",
    label: "Upload SPCK",
    expectNavHref: "/final-project",
  },
  {
    path: "/demo-day?classId=VT-C4K-PTA13",
    name: "page6-demo-day",
    label: "Thi Demo",
    expectNavHref: "/demo-day",
  },
  {
    path: "/teaching-projects?classId=VT-C4K-PTA13",
    name: "page7-teaching-projects",
    label: "Dự án Teaching",
    expectNavHref: null,
  },
  {
    path: "/admin-center",
    name: "page8-admin-center",
    label: "Quản lý Cơ sở",
    expectNavHref: "/admin-center",
  },
  {
    path: "/google-form",
    name: "page10-google-form",
    label: "Google Form",
    expectNavHref: "/google-form",
  },
  {
    path: "/syllabus-config",
    name: "page9-syllabus-config",
    label: "Cài đặt",
    expectNavHref: "/syllabus-config",
  },
];

const RESPONSIVE_ROUTES = ["/", "/admin-center", "/google-form"] as const;
const RESPONSIVE_VIEWPORTS = [
  { width: 1024, height: 768 },
  { width: 390, height: 844 },
] as const;

async function auditResponsiveNavbar(
  page: Page,
  baseUrl: string,
  routePath: string,
  theme: "light" | "dark",
  vp: { width: number; height: number }
): Promise<void> {
  await page.setViewportSize(vp);
  await page.goto(`${baseUrl}${routePath}`, {
    waitUntil: "domcontentloaded",
    timeout: 45000,
  });
  await page.evaluate((t) => document.documentElement.setAttribute("data-theme", t), theme);
  await page.waitForTimeout(450);

  const beforeClick = await page.evaluate(() => {
    const canvas = document.createElement("canvas");
    canvas.width = 1;
    canvas.height = 1;
    const ctx = canvas.getContext("2d", { willReadFrequently: true })!;
    type Rgba = { r: number; g: number; b: number; a: number };
    const parseRgba = (str: string): Rgba | null => {
      if (!str || str === "transparent") return null;
      ctx.clearRect(0, 0, 1, 1);
      ctx.fillStyle = str;
      ctx.fillRect(0, 0, 1, 1);
      const d = ctx.getImageData(0, 0, 1, 1).data;
      return { r: d[0], g: d[1], b: d[2], a: d[3] / 255 };
    };
    const blendOver = (fg: Rgba, bg: Rgba): Rgba => ({
      r: Math.round(fg.r * fg.a + bg.r * (1 - fg.a)),
      g: Math.round(fg.g * fg.a + bg.g * (1 - fg.a)),
      b: Math.round(fg.b * fg.a + bg.b * (1 - fg.a)),
      a: 1,
    });
    const relLum = (c: { r: number; g: number; b: number }) => {
      const lin = [c.r, c.g, c.b].map((v) => {
        const s = v / 255;
        return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
      });
      return 0.2126 * lin[0] + 0.7152 * lin[1] + 0.0722 * lin[2];
    };
    const contrastRatio = (a: Rgba, b: Rgba) => {
      const fg = a.a < 0.99 ? blendOver(a, b) : a;
      const l1 = relLum(fg);
      const l2 = relLum(b);
      return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
    };
    const getEffectiveBg = (el: Element | null): Rgba => {
      const layers: Rgba[] = [];
      let cur: Element | null = el;
      let base: Rgba = { r: 255, g: 255, b: 255, a: 1 };
      while (cur) {
        const bg = parseRgba(getComputedStyle(cur).backgroundColor);
        if (bg && bg.a > 0.01) {
          if (bg.a >= 0.99) {
            base = { r: bg.r, g: bg.g, b: bg.b, a: 1 };
            break;
          }
          layers.push(bg);
        }
        cur = cur.parentElement;
      }
      let acc = base;
      for (let i = layers.length - 1; i >= 0; i--) {
        acc = blendOver(layers[i], acc);
      }
      return acc;
    };

    const overflow = document.documentElement.scrollWidth - window.innerWidth;
    const desktopNav =
      document.querySelector('header.mindx-navbar nav[aria-label="Điều hướng chính"]') ||
      document.querySelector("header.mindx-navbar nav");
    const desktopNavVisibleLinks = desktopNav
      ? Array.from(desktopNav.querySelectorAll("a")).filter((a) => {
          const r = a.getBoundingClientRect();
          return r.width > 0 && r.height > 0;
        }).length
      : 0;
    const desktopNavDisplay = desktopNav ? getComputedStyle(desktopNav).display : "none";

    const toggle = document.querySelector(
      '[data-testid="navbar-mobile-menu-toggle"]'
    ) as HTMLButtonElement | null;
    const toggleRect = toggle ? toggle.getBoundingClientRect() : null;
    const toggleFg = toggle ? parseRgba(getComputedStyle(toggle).color) : null;
    const toggleBg = toggle ? getEffectiveBg(toggle) : null;
    const toggleContrast =
      toggleFg && toggleBg ? Number(contrastRatio(toggleFg, toggleBg).toFixed(2)) : 0;

    const header = document.querySelector("header.mindx-navbar") as HTMLElement | null;
    const headerHeight = header ? Number(header.getBoundingClientRect().height.toFixed(1)) : 999;

    const panelPresentBefore = Boolean(
      document.querySelector('[data-testid="navbar-mobile-menu-panel"]')
    );

    return {
      overflow,
      headerHeight,
      desktopNavDisplay,
      desktopNavVisibleLinks,
      toggleExists: Boolean(toggle),
      toggleVisible: Boolean(toggleRect && toggleRect.width > 0 && toggleRect.height > 0),
      toggleRight: toggleRect ? Number(toggleRect.right.toFixed(1)) : 9999,
      toggleExpanded: toggle?.getAttribute("aria-expanded") || null,
      toggleContrast,
      panelPresentBefore,
    };
  });

  const tag = `[${theme} ${vp.width}x${vp.height} ${routePath}]`;
  assert.ok(
    beforeClick.overflow <= 1,
    `${tag} tràn ngang ${beforeClick.overflow}px trước khi mở menu`
  );
  assert.ok(
    beforeClick.headerHeight <= 60,
    `${tag} header height phải <= 60px, nhận được ${beforeClick.headerHeight}px`
  );
  assert.equal(
    beforeClick.desktopNavVisibleLinks,
    0,
    `${tag} desktop nav phải ẩn hoàn toàn ở < 1280px (display=${beforeClick.desktopNavDisplay}, visibleLinks=${beforeClick.desktopNavVisibleLinks})`
  );
  assert.equal(beforeClick.toggleExists, true, `${tag} thiếu nút navbar-mobile-menu-toggle`);
  assert.equal(beforeClick.toggleVisible, true, `${tag} nút navbar-mobile-menu-toggle phải hiển thị`);
  assert.ok(
    beforeClick.toggleRight <= vp.width + 1,
    `${tag} nút navbar-mobile-menu-toggle tràn viewport (right=${beforeClick.toggleRight} > ${vp.width})`
  );
  assert.equal(beforeClick.toggleExpanded, "false", `${tag} aria-expanded ban đầu phải là false`);
  assert.ok(
    beforeClick.toggleContrast >= 4.5,
    `${tag} nút navbar-mobile-menu-toggle tương phản < 4.5 (${beforeClick.toggleContrast})`
  );
  assert.equal(beforeClick.panelPresentBefore, false, `${tag} mobile menu panel không được mở sẵn`);

  // Click mobile menu toggle to open
  await page.click('[data-testid="navbar-mobile-menu-toggle"]');
  await page.waitForSelector('[data-testid="navbar-mobile-menu-panel"]', {
    state: "visible",
    timeout: 5000,
  });

  const afterOpen = await page.evaluate(() => {
    const overflow = document.documentElement.scrollWidth - window.innerWidth;
    const toggle = document.querySelector(
      '[data-testid="navbar-mobile-menu-toggle"]'
    ) as HTMLButtonElement | null;
    const panel = document.querySelector(
      '[data-testid="navbar-mobile-menu-panel"]'
    ) as HTMLElement | null;
    const panelRect = panel ? panel.getBoundingClientRect() : null;
    const links = panel ? Array.from(panel.querySelectorAll("a")) : [];
    const hasGoogleFormLink = links.some((a) => a.getAttribute("href") === "/google-form");
    return {
      overflow,
      toggleExpanded: toggle?.getAttribute("aria-expanded") || null,
      panelVisible: Boolean(panelRect && panelRect.width > 0 && panelRect.height > 0),
      panelRight: panelRect ? Number(panelRect.right.toFixed(1)) : 9999,
      linkCount: links.length,
      hasGoogleFormLink,
    };
  });

  assert.ok(
    afterOpen.overflow <= 1,
    `${tag} tràn ngang ${afterOpen.overflow}px khi mở mobile menu`
  );
  assert.equal(afterOpen.toggleExpanded, "true", `${tag} aria-expanded sau khi bấm phải là true`);
  assert.equal(afterOpen.panelVisible, true, `${tag} mobile menu panel phải hiển thị`);
  assert.ok(
    afterOpen.panelRight <= vp.width + 1,
    `${tag} mobile menu panel tràn viewport (right=${afterOpen.panelRight} > ${vp.width})`
  );
  assert.ok(
    afterOpen.linkCount >= 8,
    `${tag} mobile menu phải chứa đủ >= 8 mục điều hướng, nhận được ${afterOpen.linkCount}`
  );
  assert.equal(
    afterOpen.hasGoogleFormLink,
    true,
    `${tag} mobile menu thiếu liên kết /google-form`
  );

  // Close menu cleanly
  await page.click('[data-testid="navbar-mobile-menu-toggle"]');
  await page.waitForTimeout(150);
  const closedState = await page.evaluate(() => ({
    expanded:
      document
        .querySelector('[data-testid="navbar-mobile-menu-toggle"]')
        ?.getAttribute("aria-expanded") || null,
    panelCount: document.querySelectorAll('[data-testid="navbar-mobile-menu-panel"]').length,
  }));
  assert.equal(closedState.expanded, "false", `${tag} aria-expanded sau khi đóng phải là false`);
  assert.equal(closedState.panelCount, 0, `${tag} mobile menu panel phải đóng sạch`);
}

async function auditGoogleFormInteractive(
  page: Page,
  baseUrl: string,
  theme: "light" | "dark"
): Promise<void> {
  const tag = `[${theme} /google-form interactive]`;

  // ---------------------------------------------------------------------------
  // A. Empty & Error State Audit (503 config/history + 500 fetch-lms-students)
  // ---------------------------------------------------------------------------
  const errorConfigHandler = async (route: any) => {
    await route.fulfill({
      status: 503,
      contentType: "application/json",
      body: JSON.stringify({ success: false, error: "Mô phỏng máy chủ cấu hình tạm gián đoạn" }),
    });
  };
  const errorHistoryHandler = async (route: any) => {
    await route.fulfill({
      status: 503,
      contentType: "application/json",
      body: JSON.stringify({ success: false, error: "Mô phỏng lỗi tải lịch sử" }),
    });
  };
  const errorFetchHandler = async (route: any) => {
    await route.fulfill({
      status: 500,
      contentType: "application/json",
      body: JSON.stringify({ success: false, error: "Mô phỏng lỗi đọc danh sách học viên LMS" }),
    });
  };

  await page.route("**/api/google-form/config", errorConfigHandler);
  await page.route("**/api/google-form/history*", errorHistoryHandler);
  await page.route("**/api/google-form/fetch-lms-students", errorFetchHandler);

  try {
    await page.setViewportSize({ width: 1280, height: 800 });
    await page.goto(`${baseUrl}/google-form`, {
      waitUntil: "domcontentloaded",
      timeout: 45000,
    });
    await page.evaluate((t) => document.documentElement.setAttribute("data-theme", t), theme);
    await page.waitForSelector('[data-testid="gf-roster-table"]', { timeout: 15000 });
    await page.waitForTimeout(350);

    const emptyAudit = await page.evaluate(() => ({
      overflow: document.documentElement.scrollWidth - window.innerWidth,
      rowCount: document.querySelectorAll('[data-testid^="gf-roster-row-"]').length,
      hasOpenConfigBtn: Boolean(document.querySelector('[data-testid="gf-open-config-btn"]')),
      hasTable: Boolean(document.querySelector('[data-testid="gf-roster-table"]')),
    }));
    assert.ok(emptyAudit.overflow <= 1, `${tag} empty/503 state tràn ngang ${emptyAudit.overflow}px`);
    assert.equal(emptyAudit.rowCount, 0, `${tag} empty state phải có 0 dòng học viên`);
    assert.equal(emptyAudit.hasOpenConfigBtn, true, `${tag} thiếu nút mở cấu hình ở trạng thái lỗi`);
    assert.equal(emptyAudit.hasTable, true, `${tag} thiếu bảng duyệt học viên ở trạng thái rỗng`);

    // Trigger error banner cleanly via intercepted 500 fetch
    await page.fill('[data-testid="gf-class-codes-input"]', "VT-C4K-PTA13");
    await page.click('[data-testid="gf-fetch-lms-btn"]');
    await page.waitForSelector('[data-testid="gf-banner-error"]', {
      state: "visible",
      timeout: 10000,
    });

    const errBannerAudit = await page.evaluate(() => {
      const canvas = document.createElement("canvas");
      canvas.width = 1;
      canvas.height = 1;
      const ctx = canvas.getContext("2d", { willReadFrequently: true })!;
      type Rgba = { r: number; g: number; b: number; a: number };
      const parseRgba = (str: string): Rgba | null => {
        if (!str || str === "transparent") return null;
        ctx.clearRect(0, 0, 1, 1);
        ctx.fillStyle = str;
        ctx.fillRect(0, 0, 1, 1);
        const d = ctx.getImageData(0, 0, 1, 1).data;
        return { r: d[0], g: d[1], b: d[2], a: d[3] / 255 };
      };
      const blendOver = (fg: Rgba, bg: Rgba): Rgba => ({
        r: Math.round(fg.r * fg.a + bg.r * (1 - fg.a)),
        g: Math.round(fg.g * fg.a + bg.g * (1 - fg.a)),
        b: Math.round(fg.b * fg.a + bg.b * (1 - fg.a)),
        a: 1,
      });
      const relLum = (c: { r: number; g: number; b: number }) => {
        const lin = [c.r, c.g, c.b].map((v) => {
          const s = v / 255;
          return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
        });
        return 0.2126 * lin[0] + 0.7152 * lin[1] + 0.0722 * lin[2];
      };
      const contrastRatio = (a: Rgba, b: Rgba) => {
        const fg = a.a < 0.99 ? blendOver(a, b) : a;
        const l1 = relLum(fg);
        const l2 = relLum(b);
        return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
      };
      const getEffectiveBg = (el: Element | null): Rgba => {
        const layers: Rgba[] = [];
        let cur: Element | null = el;
        let base: Rgba = { r: 255, g: 255, b: 255, a: 1 };
        while (cur) {
          const bg = parseRgba(getComputedStyle(cur).backgroundColor);
          if (bg && bg.a > 0.01) {
            if (bg.a >= 0.99) {
              base = { r: bg.r, g: bg.g, b: bg.b, a: 1 };
              break;
            }
            layers.push(bg);
          }
          cur = cur.parentElement;
        }
        let acc = base;
        for (let i = layers.length - 1; i >= 0; i--) acc = blendOver(layers[i], acc);
        return acc;
      };

      const banner = document.querySelector('[data-testid="gf-banner-error"]') as HTMLElement | null;
      const fg = banner ? parseRgba(getComputedStyle(banner).color) : null;
      const bg = banner ? getEffectiveBg(banner) : null;
      return {
        overflow: document.documentElement.scrollWidth - window.innerWidth,
        text: (banner?.textContent || "").trim(),
        contrast: fg && bg ? Number(contrastRatio(fg, bg).toFixed(2)) : 0,
      };
    });
    assert.ok(
      errBannerAudit.overflow <= 1,
      `${tag} error banner gây tràn ngang ${errBannerAudit.overflow}px`
    );
    assert.ok(
      errBannerAudit.text.includes("Mô phỏng lỗi"),
      `${tag} error banner thiếu nội dung lỗi: ${errBannerAudit.text}`
    );
    assert.ok(
      errBannerAudit.contrast >= 4.5,
      `${tag} error banner tương phản < 4.5 (${errBannerAudit.contrast})`
    );
  } finally {
    await page.unroute("**/api/google-form/config", errorConfigHandler);
    await page.unroute("**/api/google-form/history*", errorHistoryHandler);
    await page.unroute("**/api/google-form/fetch-lms-students", errorFetchHandler);
  }

  // ---------------------------------------------------------------------------
  // B. Open MappingConfigModal WCAG AA Contrast & Viewport Fit + C. 200 Rows
  // ---------------------------------------------------------------------------
  const mockProfile = {
    id: 1,
    profileKey: "default",
    label: "Biểu mẫu hành chính MindX",
    formId: "1FAIpQLSeMockAuditFormId1234567890",
    formUrl: "https://docs.google.com/forms/d/e/1FAIpQLSeMockAuditFormId1234567890/viewform",
    configVersion: 2,
    studentNameQuestion: "Tên của em là?",
    classCodeQuestion: "Mã lớp của em là?",
    campusAutoMap: {
      VT: "Vũng Tàu - 205A Lê Hồng Phong",
    },
    isActive: true,
    createdAt: "2026-12-26 08:00:00",
    updatedAt: "2026-12-26 08:00:00",
  };
  const mockMappings = [
    {
      id: 101,
      profileId: 1,
      configVersion: 2,
      question: "Cơ sở trường MindX mà em đang học",
      fieldType: "select",
      value: "auto",
      sortOrder: 0,
      createdAt: "2026-12-26 08:00:00",
      updatedAt: "2026-12-26 08:00:00",
    },
    {
      id: 102,
      profileId: 1,
      configVersion: 2,
      question: "Khối lớp hành chính",
      fieldType: "radio",
      value: "Coding",
      sortOrder: 1,
      createdAt: "2026-12-26 08:00:00",
      updatedAt: "2026-12-26 08:00:00",
    },
  ];
  const mock200Students = Array.from({ length: 200 }, (_, i) => {
    const num = String(i + 1).padStart(3, "0");
    const classIdx = i % 3;
    const classCode =
      classIdx === 0 ? "VT-C4K-PTA13" : classIdx === 1 ? "VT-C4K-PTA13-HB" : "VT-ROB-ARMI13";
    const classId =
      classIdx === 0 ? "cls-pta13" : classIdx === 1 ? "cls-pta13-hb" : "cls-armi13";
    return {
      lmsStudentId: `STU_SIM_${num}`,
      studentName: `Học viên Mô phỏng ${num}`,
      actualClassId: classId,
      actualClassCode: classCode,
      obligationClassId: classId,
      courseId: classIdx === 2 ? "course-armi" : "course-pta",
      activeInClass: true,
    };
  });

  const okConfigHandler = async (route: any) => {
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({
        success: true,
        profile: mockProfile,
        profiles: [mockProfile],
        mappings: mockMappings,
        suggestedClasses: ["VT-C4K-PTA13", "VT-C4K-PTA13-HB", "VT-ROB-ARMI13"],
        outboundGuardStatus: "ALLOWED",
        outboundGuardLocked: false,
        outboundGuardReason: null,
      }),
    });
  };
  const okHistoryHandler = async (route: any) => {
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({
        success: true,
        submissions: [],
        batches: [],
        unresolvedUnknowns: [],
      }),
    });
  };
  const okFetch200Handler = async (route: any) => {
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({
        success: true,
        students: mock200Students,
        conflicts: [],
        classSummaries: [
          { classCode: "VT-C4K-PTA13", lmsClassId: "cls-pta13", activeCount: 67 },
          { classCode: "VT-C4K-PTA13-HB", lmsClassId: "cls-pta13-hb", activeCount: 67 },
          { classCode: "VT-ROB-ARMI13", lmsClassId: "cls-armi13", activeCount: 66 },
        ],
      }),
    });
  };
  const okSimulate200Handler = async (route: any) => {
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({
        success: true,
        executionMode: "local_simulation",
        profile: mockProfile,
        periodKey: "2026-W52",
        canApprove: true,
        approvedSnapshotHash: "a".repeat(64),
        conflicts: [],
        previewRows: mock200Students.map((s, idx) => ({
          index: idx,
          lmsStudentId: s.lmsStudentId,
          studentName: s.studentName,
          actualClassId: s.actualClassId,
          actualClassCode: s.actualClassCode,
          obligationClassId: s.obligationClassId,
          campusValue: "Vũng Tàu - 205A Lê Hồng Phong",
          answers: {},
          blocked: false,
          conflictKinds: [],
        })),
      }),
    });
  };

  await page.route("**/api/google-form/config", okConfigHandler);
  await page.route("**/api/google-form/history*", okHistoryHandler);
  await page.route("**/api/google-form/fetch-lms-students", okFetch200Handler);
  await page.route("**/api/google-form/simulate", okSimulate200Handler);

  try {
    await page.setViewportSize({ width: 1280, height: 800 });
    await page.goto(`${baseUrl}/google-form`, {
      waitUntil: "domcontentloaded",
      timeout: 45000,
    });
    await page.evaluate((t) => document.documentElement.setAttribute("data-theme", t), theme);
    await page.waitForSelector('[data-testid="gf-open-config-btn"]', { timeout: 15000 });
    await page.waitForTimeout(350);

    // B. Open MappingConfigModal and audit contrast + viewport fit at 1280x800 & 390x844
    await page.click('[data-testid="gf-open-config-btn"]');
    await page.waitForSelector('[data-testid="gf-mapping-config-modal"]', {
      state: "visible",
      timeout: 10000,
    });

    for (const modalVp of [
      { width: 1280, height: 800 },
      { width: 390, height: 844 },
    ]) {
      await page.setViewportSize(modalVp);
      await page.waitForTimeout(250);

      const modalAudit = await page.evaluate(() => {
        const canvas = document.createElement("canvas");
        canvas.width = 1;
        canvas.height = 1;
        const ctx = canvas.getContext("2d", { willReadFrequently: true })!;
        type Rgba = { r: number; g: number; b: number; a: number };
        const parseRgba = (str: string): Rgba | null => {
          if (!str || str === "transparent") return null;
          ctx.clearRect(0, 0, 1, 1);
          ctx.fillStyle = str;
          ctx.fillRect(0, 0, 1, 1);
          const d = ctx.getImageData(0, 0, 1, 1).data;
          return { r: d[0], g: d[1], b: d[2], a: d[3] / 255 };
        };
        const blendOver = (fg: Rgba, bg: Rgba): Rgba => ({
          r: Math.round(fg.r * fg.a + bg.r * (1 - fg.a)),
          g: Math.round(fg.g * fg.a + bg.g * (1 - fg.a)),
          b: Math.round(fg.b * fg.a + bg.b * (1 - fg.a)),
          a: 1,
        });
        const relLum = (c: { r: number; g: number; b: number }) => {
          const lin = [c.r, c.g, c.b].map((v) => {
            const s = v / 255;
            return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
          });
          return 0.2126 * lin[0] + 0.7152 * lin[1] + 0.0722 * lin[2];
        };
        const contrastRatio = (a: Rgba, b: Rgba) => {
          const fg = a.a < 0.99 ? blendOver(a, b) : a;
          const l1 = relLum(fg);
          const l2 = relLum(b);
          return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
        };
        const getEffectiveBg = (el: Element | null): Rgba => {
          const layers: Rgba[] = [];
          let cur: Element | null = el;
          let base: Rgba = { r: 255, g: 255, b: 255, a: 1 };
          while (cur) {
            const bg = parseRgba(getComputedStyle(cur).backgroundColor);
            if (bg && bg.a > 0.01) {
              if (bg.a >= 0.99) {
                base = { r: bg.r, g: bg.g, b: bg.b, a: 1 };
                break;
              }
              layers.push(bg);
            }
            cur = cur.parentElement;
          }
          let acc = base;
          for (let i = layers.length - 1; i >= 0; i--) acc = blendOver(layers[i], acc);
          return acc;
        };

        const modal = document.querySelector(
          '[data-testid="gf-mapping-config-modal"]'
        ) as HTMLElement | null;
        const card = modal?.querySelector(".neo-section-card") as HTMLElement | null;
        const rect = card ? card.getBoundingClientRect() : null;
        const scrollBody = card?.querySelector(".overflow-y-auto") as HTMLElement | null;
        const bodyHorizOverflow = scrollBody
          ? scrollBody.scrollWidth - scrollBody.clientWidth
          : 0;
        const pageOverflow = document.documentElement.scrollWidth - window.innerWidth;

        const lowContrastItems: string[] = [];
        const targets = card
          ? Array.from(
              card.querySelectorAll(
                'h2, h3, label > span, button[data-testid="gf-config-save-btn"], button[data-testid="gf-add-mapping-btn"], button[data-testid="gf-mapping-config-close"]'
              )
            )
          : [];
        for (const el of targets) {
          const cs = getComputedStyle(el);
          if (cs.display === "none" || cs.visibility === "hidden") continue;
          const r = el.getBoundingClientRect();
          if (r.width === 0 || r.height === 0) continue;
          const fg = parseRgba(cs.color);
          const bg = getEffectiveBg(el);
          if (fg && bg) {
            const cr = contrastRatio(fg, bg);
            if (cr < 4.5) {
              lowContrastItems.push(
                `${el.tagName}("${(el.textContent || "").trim().slice(0, 32)}"): ${cr.toFixed(2)}`
              );
            }
          }
        }

        return {
          hasCard: Boolean(card && rect),
          left: rect ? Number(rect.left.toFixed(1)) : -999,
          top: rect ? Number(rect.top.toFixed(1)) : -999,
          right: rect ? Number(rect.right.toFixed(1)) : 9999,
          bottom: rect ? Number(rect.bottom.toFixed(1)) : 9999,
          width: rect ? Number(rect.width.toFixed(1)) : 0,
          height: rect ? Number(rect.height.toFixed(1)) : 0,
          pageOverflow,
          bodyHorizOverflow,
          checkedTargets: targets.length,
          lowContrastItems,
        };
      });

      const mTag = `${tag} MappingConfigModal ${modalVp.width}x${modalVp.height}`;
      assert.equal(modalAudit.hasCard, true, `${mTag}: không tìm thấy khung modal`);
      assert.ok(modalAudit.width > 200 && modalAudit.height > 200, `${mTag}: kích thước modal bất thường`);
      assert.ok(
        modalAudit.left >= -1 && modalAudit.top >= -1,
        `${mTag}: modal tràn mép trên/trái (left=${modalAudit.left}, top=${modalAudit.top})`
      );
      assert.ok(
        modalAudit.right <= modalVp.width + 1 && modalAudit.bottom <= modalVp.height + 1,
        `${mTag}: modal tràn khỏi viewport (right=${modalAudit.right}/${modalVp.width}, bottom=${modalAudit.bottom}/${modalVp.height})`
      );
      assert.ok(
        modalAudit.pageOverflow <= 1,
        `${mTag}: trang tràn ngang ${modalAudit.pageOverflow}px khi mở modal`
      );
      assert.ok(
        modalAudit.bodyHorizOverflow <= 2,
        `${mTag}: thân modal tràn ngang ${modalAudit.bodyHorizOverflow}px`
      );
      assert.ok(modalAudit.checkedTargets >= 4, `${mTag}: không đủ phần tử để đo WCAG AA`);
      assert.deepEqual(
        modalAudit.lowContrastItems,
        [],
        `${mTag}: phần tử thiếu tương phản WCAG AA (< 4.5): ${modalAudit.lowContrastItems.join("; ")}`
      );
    }

    // Close modal cleanly at desktop viewport
    await page.setViewportSize({ width: 1280, height: 800 });
    await page.waitForTimeout(150);
    await page.click('[data-testid="gf-mapping-config-close"]');
    await page.waitForSelector('[data-testid="gf-mapping-config-modal"]', {
      state: "detached",
      timeout: 5000,
    });

    // C. 200 Simulated Student Rows Audit (1280x800 & 1024x768) + Local Simulation Approval Badge
    await page.fill(
      '[data-testid="gf-class-codes-input"]',
      "VT-C4K-PTA13, VT-C4K-PTA13-HB, VT-ROB-ARMI13"
    );
    await page.click('[data-testid="gf-fetch-lms-btn"]');
    await page.waitForSelector('[data-testid="gf-roster-row-199"]', { timeout: 15000 });

    for (const rowsVp of [
      { width: 1280, height: 800 },
      { width: 1024, height: 768 },
    ]) {
      await page.setViewportSize(rowsVp);
      await page.waitForTimeout(250);

      const rowsAudit = await page.evaluate(() => {
        const table = document.querySelector('[data-testid="gf-roster-table"]') as HTMLElement | null;
        const wrap = table?.parentElement as HTMLElement | null;
        const wrapRect = wrap ? wrap.getBoundingClientRect() : null;
        return {
          rowCount: document.querySelectorAll('[data-testid^="gf-roster-row-"]').length,
          overflow: document.documentElement.scrollWidth - window.innerWidth,
          wrapRight: wrapRect ? Number(wrapRect.right.toFixed(1)) : 9999,
        };
      });
      assert.equal(
        rowsAudit.rowCount,
        200,
        `${tag} ${rowsVp.width}x${rowsVp.height}: phải hiển thị đủ 200 dòng, nhận được ${rowsAudit.rowCount}`
      );
      assert.ok(
        rowsAudit.overflow <= 1,
        `${tag} ${rowsVp.width}x${rowsVp.height}: 200 dòng gây tràn ngang ${rowsAudit.overflow}px`
      );
      assert.ok(
        rowsAudit.wrapRight <= rowsVp.width + 1,
        `${tag} ${rowsVp.width}x${rowsVp.height}: khung bảng 200 dòng tràn mép phải (${rowsAudit.wrapRight} > ${rowsVp.width})`
      );
    }

    // Run local simulation and verify approved snapshot hash badge renders cleanly with WCAG AA contrast
    await page.setViewportSize({ width: 1280, height: 800 });
    await page.click('[data-testid="gf-simulate-btn"]');
    await page.waitForSelector('[data-testid="gf-approved-hash-badge"]', {
      state: "visible",
      timeout: 10000,
    });
    const simAudit = await page.evaluate(() => {
      const canvas = document.createElement("canvas");
      canvas.width = 1;
      canvas.height = 1;
      const ctx = canvas.getContext("2d", { willReadFrequently: true })!;
      type Rgba = { r: number; g: number; b: number; a: number };
      const parseRgba = (str: string): Rgba | null => {
        if (!str || str === "transparent") return null;
        ctx.clearRect(0, 0, 1, 1);
        ctx.fillStyle = str;
        ctx.fillRect(0, 0, 1, 1);
        const d = ctx.getImageData(0, 0, 1, 1).data;
        return { r: d[0], g: d[1], b: d[2], a: d[3] / 255 };
      };
      const blendOver = (fg: Rgba, bg: Rgba): Rgba => ({
        r: Math.round(fg.r * fg.a + bg.r * (1 - fg.a)),
        g: Math.round(fg.g * fg.a + bg.g * (1 - fg.a)),
        b: Math.round(fg.b * fg.a + bg.b * (1 - fg.a)),
        a: 1,
      });
      const relLum = (c: { r: number; g: number; b: number }) => {
        const lin = [c.r, c.g, c.b].map((v) => {
          const s = v / 255;
          return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
        });
        return 0.2126 * lin[0] + 0.7152 * lin[1] + 0.0722 * lin[2];
      };
      const contrastRatio = (a: Rgba, b: Rgba) => {
        const fg = a.a < 0.99 ? blendOver(a, b) : a;
        const l1 = relLum(fg);
        const l2 = relLum(b);
        return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
      };
      const getEffectiveBg = (el: Element | null): Rgba => {
        const layers: Rgba[] = [];
        let cur: Element | null = el;
        let base: Rgba = { r: 255, g: 255, b: 255, a: 1 };
        while (cur) {
          const bg = parseRgba(getComputedStyle(cur).backgroundColor);
          if (bg && bg.a > 0.01) {
            if (bg.a >= 0.99) {
              base = { r: bg.r, g: bg.g, b: bg.b, a: 1 };
              break;
            }
            layers.push(bg);
          }
          cur = cur.parentElement;
        }
        let acc = base;
        for (let i = layers.length - 1; i >= 0; i--) acc = blendOver(layers[i], acc);
        return acc;
      };

      const badge = document.querySelector(
        '[data-testid="gf-approved-hash-badge"]'
      ) as HTMLElement | null;
      const fg = badge ? parseRgba(getComputedStyle(badge).color) : null;
      const bg = badge ? getEffectiveBg(badge) : null;
      return {
        overflow: document.documentElement.scrollWidth - window.innerWidth,
        contrast: fg && bg ? Number(contrastRatio(fg, bg).toFixed(2)) : 0,
      };
    });
    assert.ok(simAudit.overflow <= 1, `${tag} sau simulate 200 dòng tràn ngang ${simAudit.overflow}px`);
    assert.ok(
      simAudit.contrast >= 4.5,
      `${tag} gf-approved-hash-badge tương phản < 4.5 (${simAudit.contrast})`
    );
  } finally {
    await page.unroute("**/api/google-form/config", okConfigHandler);
    await page.unroute("**/api/google-form/history*", okHistoryHandler);
    await page.unroute("**/api/google-form/fetch-lms-students", okFetch200Handler);
    await page.unroute("**/api/google-form/simulate", okSimulate200Handler);
  }

  // ---------------------------------------------------------------------------
  // D. QuickClassForm (zalo-class-survey) Light/Dark + 1280x800 & 390x844
  //    WCAG AA & Overflow Audit (0 real submits!)
  // ---------------------------------------------------------------------------
  const quickProfile = {
    id: 2,
    profileKey: "zalo-class-survey",
    label: "Khảo sát cuối khóa MindX (Zalo)",
    formId: "1FAIpQLSeMockZaloQuickAudit1234567",
    formUrl:
      "https://docs.google.com/forms/d/e/1FAIpQLSeMockZaloQuickAudit1234567/viewform",
    configVersion: 1,
    studentNameQuestion: "Tên của em là?",
    classCodeQuestion: "Mã lớp của em là?",
    campusAutoMap: { VT: "Vũng Tàu - 205A Lê Hồng Phong" },
    isActive: true,
    createdAt: "2026-12-27 08:00:00",
    updatedAt: "2026-12-27 08:00:00",
  };
  const quickMappings = Array.from({ length: 10 }, (_, i) => ({
    id: 201 + i,
    profileId: 2,
    configVersion: 1,
    question: `Câu hỏi khảo sát chuẩn #${i + 1}`,
    fieldType: i === 0 ? "select" : i === 5 || i === 9 ? "text" : "radio",
    value: i === 0 ? "Vũng Tàu - 205A Lê Hồng Phong" : `Đáp án chuẩn ${i + 1}`,
    sortOrder: i,
    createdAt: "2026-12-27 08:00:00",
    updatedAt: "2026-12-27 08:00:00",
  }));
  const quickUnresolvedUnknown = {
    id: 9901,
    submissionUuid: "sub-unknown-audit-01",
    batchId: "batch-unknown-audit-01",
    profileId: 2,
    formId: quickProfile.formId,
    periodKey: "2026-W52",
    executionMode: "production",
    lmsStudentId: "STU_UNK_01",
    studentName: "Học viên Cần Đối Chiếu",
    actualClassId: "cls-pta13",
    actualClassCode: "VT-C4K-PTA13",
    obligationClassId: "cls-pta13",
    status: "UNKNOWN",
    message: "Cần đối chiếu thủ công",
    screenshotPath: null,
    createdAt: "2026-12-27 09:00:00",
    updatedAt: "2026-12-27 09:00:00",
  };

  let mockQuickLocked = false;
  let mockQuickRunningBatch = false;
  let triggerQuickPoll404 = false;
  let quickPostCalls = 0;

  const mockRunningBatch = {
    batchId: "batch-running-audit-01",
    profileId: 2,
    formId: quickProfile.formId,
    periodKey: "2026-W52",
    executionMode: "production",
    status: "RUNNING",
    totalRows: 2,
    completedRows: 1,
    createdAt: "2026-12-27 09:30:00",
    updatedAt: "2026-12-27 09:30:10",
  };
  const mockRunningSubmissions = [
    {
      id: 9902,
      submissionUuid: "sub-run-audit-01",
      batchId: mockRunningBatch.batchId,
      profileId: 2,
      formId: quickProfile.formId,
      periodKey: "2026-W52",
      executionMode: "production",
      lmsStudentId: "STU_RUN_01",
      studentName: "Học viên Đang Nộp",
      actualClassId: "cls-pta13",
      actualClassCode: "VT-C4K-PTA13",
      obligationClassId: "cls-pta13",
      status: "SUBMITTING",
      message: "Đang gửi...",
      screenshotPath: null,
      createdAt: "2026-12-27 09:30:00",
      updatedAt: "2026-12-27 09:30:10",
    },
    {
      id: 9903,
      submissionUuid: "sub-cancel-audit-02",
      batchId: mockRunningBatch.batchId,
      profileId: 2,
      formId: quickProfile.formId,
      periodKey: "2026-W52",
      executionMode: "production",
      lmsStudentId: "STU_RUN_02",
      studentName: "Học viên Đã Hủy",
      actualClassId: "cls-pta13",
      actualClassCode: "VT-C4K-PTA13",
      obligationClassId: "cls-pta13",
      status: "CANCELLED_NOT_STARTED",
      message: "Dừng khẩn cấp bởi giáo viên",
      screenshotPath: null,
      createdAt: "2026-12-27 09:30:00",
      updatedAt: "2026-12-27 09:30:10",
    },
  ];

  const quickConfigHandler = async (route: any) => {
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({
        success: true,
        profile: quickProfile,
        profiles: [mockProfile, quickProfile],
        mappings: quickMappings,
        suggestedClasses: ["VT-C4K-PTA13", "VT-ROB-ARMI13"],
        outboundGuardStatus: mockQuickLocked ? "LOCKED" : "ALLOWED",
        outboundGuardLocked: mockQuickLocked,
        outboundGuardReason: mockQuickLocked
          ? "Đang khóa gửi để kiểm tra cảnh báo UI."
          : null,
      }),
    });
  };
  const quickHistoryHandler = async (route: any) => {
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({
        success: true,
        submissions: [quickUnresolvedUnknown],
        batches: mockQuickRunningBatch ? [mockRunningBatch] : [],
        unresolvedUnknowns: [quickUnresolvedUnknown],
      }),
    });
  };
  const quickSubmitGetHandler = async (route: any) => {
    if (route.request().method() !== "GET") {
      quickPostCalls += 1;
      await route.abort("blockedbyclient");
      return;
    }
    if (!triggerQuickPoll404) {
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({
          success: true,
          batch: mockRunningBatch,
          submissions: mockRunningSubmissions,
        }),
      });
    } else {
      await route.fulfill({
        status: 404,
        contentType: "application/json",
        body: JSON.stringify({
          success: false,
          error: "Không tìm thấy đợt nộp. Kiểm tra lịch sử.",
        }),
      });
    }
  };
  const blockQuickSubmitHandler = async (route: any) => {
    quickPostCalls += 1;
    await route.abort("blockedbyclient");
  };

  await page.route("**/api/google-form/config", quickConfigHandler);
  await page.route("**/api/google-form/history*", quickHistoryHandler);
  await page.route("**/api/google-form/submit*", quickSubmitGetHandler);
  await page.route("**/api/google-form/quick", blockQuickSubmitHandler);

  try {
    await page.setViewportSize({ width: 1280, height: 800 });
    await page.goto(`${baseUrl}/google-form`, {
      waitUntil: "domcontentloaded",
      timeout: 45000,
    });
    await page.evaluate(
      (t) => document.documentElement.setAttribute("data-theme", t),
      theme
    );
    await page.waitForSelector('[data-testid="gf-quick-submit"]', {
      state: "visible",
      timeout: 15000,
    });
    await page.waitForSelector('[data-testid="gf-quick-unknown-badge"]', {
      state: "visible",
      timeout: 10000,
    });

    // Select a class chip so yellow chip styling & enabled submit CTA are audited
    await page.click('[data-testid="gf-quick-class-chip-VT-C4K-PTA13"]');
    await page.mouse.move(0, 0);
    await page.waitForTimeout(250);

    const screenshotDir = process.env.MINDX_UI_SCREENSHOT_DIR || "";
    if (screenshotDir) {
      await page.screenshot({
        path: path.join(screenshotDir, `quick-class-form-${theme}.png`),
        fullPage: false,
      });
    }

    for (const qVp of [
      { width: 1280, height: 800 },
      { width: 390, height: 844 },
    ]) {
      await page.setViewportSize(qVp);
      await page.waitForTimeout(200);

      const quickAudit = await page.evaluate(() => {
        const canvas = document.createElement("canvas");
        canvas.width = 1;
        canvas.height = 1;
        const ctx = canvas.getContext("2d", { willReadFrequently: true })!;
        type Rgba = { r: number; g: number; b: number; a: number };
        const parseRgba = (str: string): Rgba | null => {
          if (!str || str === "transparent") return null;
          ctx.clearRect(0, 0, 1, 1);
          ctx.fillStyle = str;
          ctx.fillRect(0, 0, 1, 1);
          const d = ctx.getImageData(0, 0, 1, 1).data;
          return { r: d[0], g: d[1], b: d[2], a: d[3] / 255 };
        };
        const blendOver = (fg: Rgba, bg: Rgba): Rgba => ({
          r: Math.round(fg.r * fg.a + bg.r * (1 - fg.a)),
          g: Math.round(fg.g * fg.a + bg.g * (1 - fg.a)),
          b: Math.round(fg.b * fg.a + bg.b * (1 - fg.a)),
          a: 1,
        });
        const relLum = (c: { r: number; g: number; b: number }) => {
          const lin = [c.r, c.g, c.b].map((v) => {
            const s = v / 255;
            return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
          });
          return 0.2126 * lin[0] + 0.7152 * lin[1] + 0.0722 * lin[2];
        };
        const contrastRatio = (a: Rgba, b: Rgba) => {
          const fg = a.a < 0.99 ? blendOver(a, b) : a;
          const l1 = relLum(fg);
          const l2 = relLum(b);
          return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
        };
        const getEffectiveBg = (el: Element | null): Rgba => {
          const layers: Rgba[] = [];
          let cur: Element | null = el;
          let base: Rgba = { r: 255, g: 255, b: 255, a: 1 };
          while (cur) {
            const bg = parseRgba(getComputedStyle(cur).backgroundColor);
            if (bg && bg.a > 0.01) {
              if (bg.a >= 0.99) {
                base = { r: bg.r, g: bg.g, b: bg.b, a: 1 };
                break;
              }
              layers.push(bg);
            }
            cur = cur.parentElement;
          }
          let acc = base;
          for (let i = layers.length - 1; i >= 0; i--) acc = blendOver(layers[i], acc);
          return acc;
        };

        const checkEl = (selector: string) => {
          const el = document.querySelector(selector) as HTMLElement | null;
          if (!el) return { found: false, contrast: 0, text: "" };
          const cs = getComputedStyle(el);
          const fg = parseRgba(cs.color);
          const bg = getEffectiveBg(el);
          return {
            found: true,
            contrast: fg && bg ? Number(contrastRatio(fg, bg).toFixed(2)) : 0,
            text: (el.textContent || "").trim(),
          };
        };

        const manualInput = document.querySelector(
          'input[aria-label="Mã lớp khác"]'
        ) as HTMLInputElement | null;
        const manualCs = manualInput ? getComputedStyle(manualInput) : null;
        const manualBorderWidth = manualCs
          ? parseFloat(manualCs.borderTopWidth || "0")
          : 0;
        const manualBorderColor = manualCs ? manualCs.borderTopColor : "";
        const manualBorderParsed = parseRgba(manualBorderColor);

        const selectedChip = document.querySelector(
          '[data-testid="gf-quick-class-chip-VT-C4K-PTA13"]'
        ) as HTMLElement | null;
        const selectedChipBg = selectedChip
          ? getComputedStyle(selectedChip).backgroundColor
          : "";

        return {
          overflow: document.documentElement.scrollWidth - window.innerWidth,
          h1: checkEl("main h1"),
          h2: checkEl("main h2"),
          submitBtn: checkEl('[data-testid="gf-quick-submit"]'),
          submitDisabled: Boolean(
            (
              document.querySelector(
                '[data-testid="gf-quick-submit"]'
              ) as HTMLButtonElement | null
            )?.disabled
          ),
          historyBtn: checkEl('[data-testid="gf-quick-history-btn"]'),
          advancedBtn: checkEl('[data-testid="gf-quick-advanced-btn"]'),
          unknownBadge: checkEl('[data-testid="gf-quick-unknown-badge"]'),
          selectedChip: checkEl('[data-testid="gf-quick-class-chip-VT-C4K-PTA13"]'),
          selectedChipBg,
          selectedChipPressed: selectedChip?.getAttribute("aria-pressed") || null,
          manualBorderWidth,
          manualBorderAlpha: manualBorderParsed ? manualBorderParsed.a : 0,
          manualInput: checkEl('input[aria-label="Mã lớp khác"]'),
        };
      });

      const qTag = `${tag} QuickClassForm ${qVp.width}x${qVp.height}`;
      assert.ok(
        quickAudit.overflow <= 1,
        `${qTag} tràn ngang ${quickAudit.overflow}px`
      );
      assert.equal(quickAudit.h1.found, true, `${qTag} thiếu h1`);
      assert.ok(
        quickAudit.h1.contrast >= 4.5,
        `${qTag} h1 contrast < 4.5 (${quickAudit.h1.contrast})`
      );
      assert.equal(quickAudit.h2.found, true, `${qTag} thiếu h2`);
      assert.ok(
        quickAudit.h2.contrast >= 4.5,
        `${qTag} h2 contrast < 4.5 (${quickAudit.h2.contrast})`
      );
      assert.equal(quickAudit.submitBtn.found, true, `${qTag} thiếu nút gf-quick-submit`);
      assert.equal(
        quickAudit.submitDisabled,
        false,
        `${qTag} nút gf-quick-submit phải bật khi đã chọn lớp`
      );
      assert.ok(
        quickAudit.submitBtn.contrast >= 4.5,
        `${qTag} nút gf-quick-submit contrast < 4.5 (${quickAudit.submitBtn.contrast})`
      );
      assert.ok(
        quickAudit.historyBtn.contrast >= 4.5,
        `${qTag} nút Lịch sử contrast < 4.5 (${quickAudit.historyBtn.contrast})`
      );
      assert.ok(
        quickAudit.advancedBtn.contrast >= 4.5,
        `${qTag} nút Nâng cao contrast < 4.5 (${quickAudit.advancedBtn.contrast})`
      );
      assert.equal(
        quickAudit.unknownBadge.found,
        true,
        `${qTag} thiếu gf-quick-unknown-badge`
      );
      assert.equal(
        quickAudit.unknownBadge.text,
        "1",
        `${qTag} gf-quick-unknown-badge phải hiển thị '1', nhận '${quickAudit.unknownBadge.text}'`
      );
      assert.ok(
        quickAudit.unknownBadge.contrast >= 4.5,
        `${qTag} gf-quick-unknown-badge contrast < 4.5 (${quickAudit.unknownBadge.contrast})`
      );
      assert.equal(
        quickAudit.selectedChipPressed,
        "true",
        `${qTag} chip lớp đã chọn phải có aria-pressed="true"`
      );
      assert.equal(
        quickAudit.selectedChipBg,
        "rgb(250, 204, 21)",
        `${qTag} chip lớp đã chọn phải tô vàng Neo #facc15, nhận ${quickAudit.selectedChipBg}`
      );
      assert.ok(
        quickAudit.selectedChip.contrast >= 4.5,
        `${qTag} chip lớp đã chọn contrast < 4.5 (${quickAudit.selectedChip.contrast})`
      );
      assert.ok(
        quickAudit.manualBorderWidth >= 2 && quickAudit.manualBorderAlpha > 0.5,
        `${qTag} ô 'Mã lớp khác' phải có viền rõ >= 2px (width=${quickAudit.manualBorderWidth}, alpha=${quickAudit.manualBorderAlpha})`
      );
      assert.ok(
        quickAudit.manualInput.contrast >= 4.5,
        `${qTag} ô 'Mã lớp khác' contrast < 4.5 (${quickAudit.manualInput.contrast})`
      );
    }

    // Verify Nâng cao -> Advanced view -> ← Nộp theo lớp switches back cleanly
    await page.setViewportSize({ width: 1280, height: 800 });
    await page.click('[data-testid="gf-quick-advanced-btn"]');
    await page.waitForSelector('[data-testid="gf-open-config-btn"]', {
      state: "visible",
      timeout: 10000,
    });
    await page.click('[data-testid="gf-quick-back-btn"]');
    await page.waitForSelector('[data-testid="gf-quick-submit"]', {
      state: "visible",
      timeout: 10000,
    });

    // Verify locked alert WCAG AA contrast >= 4.5 & no overflow
    mockQuickLocked = true;
    await page.goto(`${baseUrl}/google-form`, {
      waitUntil: "domcontentloaded",
      timeout: 45000,
    });
    await page.evaluate(
      (t) => document.documentElement.setAttribute("data-theme", t),
      theme
    );
    await page.waitForSelector('[data-testid="gf-quick-inactive-alert"]', {
      state: "visible",
      timeout: 15000,
    });
    const alertAudit = await page.evaluate(() => {
      const canvas = document.createElement("canvas");
      canvas.width = 1;
      canvas.height = 1;
      const ctx = canvas.getContext("2d", { willReadFrequently: true })!;
      type Rgba = { r: number; g: number; b: number; a: number };
      const parseRgba = (str: string): Rgba | null => {
        if (!str || str === "transparent") return null;
        ctx.clearRect(0, 0, 1, 1);
        ctx.fillStyle = str;
        ctx.fillRect(0, 0, 1, 1);
        const d = ctx.getImageData(0, 0, 1, 1).data;
        return { r: d[0], g: d[1], b: d[2], a: d[3] / 255 };
      };
      const blendOver = (fg: Rgba, bg: Rgba): Rgba => ({
        r: Math.round(fg.r * fg.a + bg.r * (1 - fg.a)),
        g: Math.round(fg.g * fg.a + bg.g * (1 - fg.a)),
        b: Math.round(fg.b * fg.a + bg.b * (1 - fg.a)),
        a: 1,
      });
      const relLum = (c: { r: number; g: number; b: number }) => {
        const lin = [c.r, c.g, c.b].map((v) => {
          const s = v / 255;
          return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
        });
        return 0.2126 * lin[0] + 0.7152 * lin[1] + 0.0722 * lin[2];
      };
      const contrastRatio = (a: Rgba, b: Rgba) => {
        const fg = a.a < 0.99 ? blendOver(a, b) : a;
        const l1 = relLum(fg);
        const l2 = relLum(b);
        return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
      };
      const getEffectiveBg = (el: Element | null): Rgba => {
        const layers: Rgba[] = [];
        let cur: Element | null = el;
        let base: Rgba = { r: 255, g: 255, b: 255, a: 1 };
        while (cur) {
          const bg = parseRgba(getComputedStyle(cur).backgroundColor);
          if (bg && bg.a > 0.01) {
            if (bg.a >= 0.99) {
              base = { r: bg.r, g: bg.g, b: bg.b, a: 1 };
              break;
            }
            layers.push(bg);
          }
          cur = cur.parentElement;
        }
        let acc = base;
        for (let i = layers.length - 1; i >= 0; i--) acc = blendOver(layers[i], acc);
        return acc;
      };

      const alertEl = document.querySelector(
        '[data-testid="gf-quick-inactive-alert"]'
      ) as HTMLElement | null;
      const fg = alertEl ? parseRgba(getComputedStyle(alertEl).color) : null;
      const bg = alertEl ? getEffectiveBg(alertEl) : null;
      return {
        overflow: document.documentElement.scrollWidth - window.innerWidth,
        text: (alertEl?.textContent || "").trim(),
        contrast: fg && bg ? Number(contrastRatio(fg, bg).toFixed(2)) : 0,
      };
    });
    assert.ok(
      alertAudit.overflow <= 1,
      `${tag} QuickClassForm locked alert tràn ngang ${alertAudit.overflow}px`
    );
    assert.ok(
      alertAudit.text.includes("Đang khóa gửi"),
      `${tag} QuickClassForm locked alert sai nội dung: ${alertAudit.text}`
    );
    assert.ok(
      alertAudit.contrast >= 4.5,
      `${tag} QuickClassForm locked alert contrast < 4.5 (${alertAudit.contrast})`
    );

    // Verify reload restores active RUNNING batch (Finding #3), renders CANCELLED_NOT_STARTED
    // message (Finding #6), and surfaces pollError while unfreezing Submit on terminal 4xx (Finding #4)
    mockQuickLocked = false;
    mockQuickRunningBatch = true;
    triggerQuickPoll404 = false;
    await page.goto(`${baseUrl}/google-form`, {
      waitUntil: "domcontentloaded",
      timeout: 45000,
    });
    await page.evaluate(
      (t) => document.documentElement.setAttribute("data-theme", t),
      theme
    );
    await page.waitForSelector('[data-testid="gf-quick-batch-card"]', {
      state: "visible",
      timeout: 15000,
    });
    await page.waitForFunction(
      () =>
        (
          document.querySelector('[data-testid="gf-quick-batch-card"]')
            ?.textContent || ""
        ).includes("Dừng khẩn cấp bởi giáo viên"),
      { timeout: 10000 }
    );
    const restoredAudit = await page.evaluate(() => {
      const btn = document.querySelector(
        '[data-testid="gf-quick-submit"]'
      ) as HTMLButtonElement | null;
      const card = document.querySelector(
        '[data-testid="gf-quick-batch-card"]'
      ) as HTMLElement | null;
      return {
        disabled: Boolean(btn?.disabled),
        btnText: (btn?.textContent || "").trim(),
        cardText: (card?.textContent || "").trim(),
      };
    });
    assert.equal(
      restoredAudit.disabled,
      true,
      `${tag} QuickClassForm phải khóa nút nộp khi khôi phục đợt đang chạy`
    );
    assert.ok(
      restoredAudit.btnText.includes("Đang nộp"),
      `${tag} nút nộp phải hiển thị trạng thái Đang nộp, nhận '${restoredAudit.btnText}'`
    );
    assert.ok(
      restoredAudit.cardText.includes("Dừng khẩn cấp bởi giáo viên"),
      `${tag} khung tiến độ phải hiển thị lý do CANCELLED_NOT_STARTED`
    );

    // Wait for next poll (404) -> pollError renders with WCAG AA >= 4.5 & fieldset/submit unlocks
    triggerQuickPoll404 = true;
    await page.waitForSelector('[data-testid="gf-quick-poll-error"]', {
      state: "visible",
      timeout: 10000,
    });
    const pollErrContrast = await page.evaluate(() => {
      const canvas = document.createElement("canvas");
      canvas.width = 1;
      canvas.height = 1;
      const ctx = canvas.getContext("2d", { willReadFrequently: true })!;
      type Rgba = { r: number; g: number; b: number; a: number };
      const parseRgba = (str: string): Rgba | null => {
        if (!str || str === "transparent") return null;
        ctx.clearRect(0, 0, 1, 1);
        ctx.fillStyle = str;
        ctx.fillRect(0, 0, 1, 1);
        const d = ctx.getImageData(0, 0, 1, 1).data;
        return { r: d[0], g: d[1], b: d[2], a: d[3] / 255 };
      };
      const blendOver = (fg: Rgba, bg: Rgba): Rgba => ({
        r: Math.round(fg.r * fg.a + bg.r * (1 - fg.a)),
        g: Math.round(fg.g * fg.a + bg.g * (1 - fg.a)),
        b: Math.round(fg.b * fg.a + bg.b * (1 - fg.a)),
        a: 1,
      });
      const relLum = (c: { r: number; g: number; b: number }) => {
        const lin = [c.r, c.g, c.b].map((v) => {
          const s = v / 255;
          return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
        });
        return 0.2126 * lin[0] + 0.7152 * lin[1] + 0.0722 * lin[2];
      };
      const contrastRatio = (a: Rgba, b: Rgba) => {
        const fg = a.a < 0.99 ? blendOver(a, b) : a;
        const l1 = relLum(fg);
        const l2 = relLum(b);
        return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
      };
      const getEffectiveBg = (el: Element | null): Rgba => {
        const layers: Rgba[] = [];
        let cur: Element | null = el;
        let base: Rgba = { r: 255, g: 255, b: 255, a: 1 };
        while (cur) {
          const bg = parseRgba(getComputedStyle(cur).backgroundColor);
          if (bg && bg.a > 0.01) {
            if (bg.a >= 0.99) {
              base = { r: bg.r, g: bg.g, b: bg.b, a: 1 };
              break;
            }
            layers.push(bg);
          }
          cur = cur.parentElement;
        }
        let acc = base;
        for (let i = layers.length - 1; i >= 0; i--) acc = blendOver(layers[i], acc);
        return acc;
      };
      const el = document.querySelector(
        '[data-testid="gf-quick-poll-error"]'
      ) as HTMLElement | null;
      const fg = el ? parseRgba(getComputedStyle(el).color) : null;
      const bg = el ? getEffectiveBg(el) : null;
      return fg && bg ? Number(contrastRatio(fg, bg).toFixed(2)) : 0;
    });
    assert.ok(
      pollErrContrast >= 4.5,
      `${tag} QuickClassForm pollError contrast < 4.5 (${pollErrContrast})`
    );
    await page.click('[data-testid="gf-quick-class-chip-VT-C4K-PTA13"]');
    const unlockedAfterPollErr = await page.evaluate(
      () =>
        !(
          document.querySelector(
            '[data-testid="gf-quick-submit"]'
          ) as HTMLButtonElement | null
        )?.disabled
    );
    assert.equal(
      unlockedAfterPollErr,
      true,
      `${tag} QuickClassForm không được kẹt nút nộp sau khi pollError xuất hiện`
    );

    assert.equal(quickPostCalls, 0, `${tag} KHÔNG ĐƯỢC gửi POST /api/google-form/quick khi audit UI`);
  } finally {
    await page.unroute("**/api/google-form/config", quickConfigHandler);
    await page.unroute("**/api/google-form/history*", quickHistoryHandler);
    await page.unroute("**/api/google-form/submit*", quickSubmitGetHandler);
    await page.unroute("**/api/google-form/quick", blockQuickSubmitHandler);
  }
}

async function main() {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "mindx-neo-v390-"));
  const tmpConfigDir = path.join(tmpRoot, "config");
  const tmpDbPath = path.join(tmpRoot, "test_v390.db");
  const tmpRunningClassesPath = path.join(tmpRoot, "running_classes.json");
  const tmpClassIdsPath = path.join(tmpRoot, "lms_class_ids.json");
  const tmpPwAuthDir = path.join(tmpRoot, "playwright-auth");
  const tmpTempSubsDir = path.join(tmpRoot, "temp_submissions");
  const spckMockDir = path.join(tmpRoot, "spck", "VT-C4K-PTA13");
  fs.mkdirSync(tmpConfigDir, { recursive: true });
  fs.mkdirSync(tmpPwAuthDir, { recursive: true });
  fs.mkdirSync(tmpTempSubsDir, { recursive: true });
  fs.mkdirSync(spckMockDir, { recursive: true });

  const realConfigDir = path.join(process.cwd(), "data", "config");
  for (const cfgFile of ["courses_syllabus.json", "quick_tags.json"]) {
    const srcPath = path.join(realConfigDir, cfgFile);
    if (fs.existsSync(srcPath)) {
      fs.copyFileSync(srcPath, path.join(tmpConfigDir, cfgFile));
    }
  }

  process.env.ALLOWED_LOCAL_DIRS = tmpRoot;
  process.env.MINDX_ALLOWED_EXTRA_PATHS = tmpRoot;
  process.env.MINDX_DATA_DIR = tmpRoot;
  process.env.MINDX_DB_PATH = tmpDbPath;
  process.env.MINDX_CONFIG_DIR = tmpConfigDir;
  process.env.MINDX_RUNNING_CLASSES_PATH = tmpRunningClassesPath;
  process.env.MINDX_LMS_CLASS_IDS_PATH = tmpClassIdsPath;
  process.env.MINDX_PLAYWRIGHT_AUTH_DIR = tmpPwAuthDir;
  process.env.MINDX_TEMP_SUBMISSIONS_DIR = tmpTempSubsDir;
  process.env.MINDX_DISABLE_SCHEDULER = "1";

  const {
    adminCenterRepo,
    classSessionRepo,
    closeDb,
    sessionFeedbackRepo,
    studentRepo,
  } = await import("../src/lib/db/sqlite");
  const { saveRunningClasses } = await import("../src/lib/db/json-config");

  const classId = "VT-C4K-PTA13";
  saveRunningClasses([
    {
      classCode: classId,
      courseName: "PTA13 — Lập trình Python Cơ bản",
      status: "Running",
      startDate: "2026-10-10",
      endDate: "2027-01-16",
    },
    {
      classCode: "VT-ROB-ARMI13",
      courseName: "ARMI13 — VEX GO Robotics",
      status: "Running",
      startDate: "2026-10-15",
      endDate: "2027-01-21",
    },
  ]);

  const students = [
    { id: "STU_V390_01", name: "Nguyễn Minh Anh" },
    { id: "STU_V390_02", name: "Trần Quốc Bảo" },
    { id: "STU_V390_03", name: "Lê Gia Hân" },
  ];
  for (const st of students) {
    studentRepo.upsert({
      studentId: st.id,
      classId,
      fullName: st.name,
      isActive: 1,
    });
  }

  for (let s = 1; s <= 14; s++) {
    classSessionRepo.upsert({
      classId,
      className: classId,
      sessionId: `${classId}_S_${s}`,
      sessionNumber: s,
      topic: `Buổi ${s}: Lập trình Python thực hành`,
      date: `2026-11-${String(Math.min(28, 10 + s)).padStart(2, "0")}`,
    });
  }

  sessionFeedbackRepo.upsert({
    classId,
    sessionId: `${classId}_S_6`,
    studentId: "STU_V390_01",
    attendanceStatus: "PRESENT",
    quickTagsJson: JSON.stringify(["Tiếp thu tốt", "Hăng hái phát biểu"]),
    teacherNote: "Hoàn thành tốt bài thực hành trên lớp",
    finalText:
      "- **Điểm mạnh của học viên:** Con nắm chắc kiến thức buổi học và chủ động thử thách.\n- **Điểm cần cải thiện:** Cần chú ý rà soát kỹ tên biến trước khi chạy.\n- **Lời khuyên:** Thầy khuyên con giữ vững tinh thần học tập tích cực.",
    status: "VERIFIED",
    contentHash: "",
  });

  adminCenterRepo.upsertClass({
    classCode: "VT-C4K-PTA13",
    centerCode: "205ALHP",
    lmsClassId: "lms_pta13",
    courseName: "PTA13",
    blockType: "CODING",
    isMakeupClass: 0,
    status: "Running",
    startDate: "2026-10-10",
    endDate: "2027-01-16",
    currentSessionNumber: 6,
    currentSessionDate: "2026-11-22",
    timeSlot: "14:00 - 16:00",
    mainTeacher: "Dương Anh Quang",
    assistantTeacher: "Nguyễn Văn A",
    specialEvent: "",
    activeStudentCount: 7,
    teachingStudentCount: 7,
    weeklyOpsJson: JSON.stringify({
      currentSessionNumber: 6,
      sessionDate: "2026-11-22",
      attendanceStatus: "COMPLETED",
      presentCount: 7,
      absentCount: 0,
      unmarkedCount: 0,
      totalActive: 7,
      commentWrittenCount: 7,
      commentVerifiedCount: 7,
      commentStatus: "COMPLETED",
      hasSummaryAndHomework: true,
      summaryMissingSessions: [],
      overdue48hSessions: [],
      checkpoint1Status: "COMPLETED",
      checkpoint2Status: "NOT_DUE",
      checkpointAlerts: [],
    }),
    btvnSummaryJson: JSON.stringify({
      latestHomeworkSessionNumber: 5,
      totalStudents: 7,
      notSubmittedCellsCount: 0,
      ungradedCellsCount: 0,
      lowSubmissionWarning: false,
      teachingScoredCellsCount: 35,
      isOutOfSyncWithTeaching: false,
      missingSessionsList: [],
    }),
    spckAuditJson: JSON.stringify({
      inSpckWindow: false,
      eligible12Plus: false,
      sessionsChecked: [],
      missingItems: [],
      session14EvalComplete: false,
      session14LettersCount: 0,
    }),
    spckTasksJson: JSON.stringify({
      eligibleGt9: false,
      taskStatus: "NOT_DUE",
      taskCount: 0,
      totalWeightPercent: 0,
      assignedStudentCount: 0,
      lastSyncedAt: null,
    }),
    earlyWarningsJson: "[]",
    lmsReportCardSnapshotJson: "{}",
    btvnSyncStatus: "VERIFIED",
    btvnSyncedAt: new Date().toISOString(),
    btvnLastError: "",
    spckTasksSyncStatus: "IDLE",
    spckTasksSyncedAt: "",
    spckTasksLastError: "",
    lastScannedAt: new Date().toISOString(),
    lastError: "",
  });
  adminCenterRepo.upsertClass({
    classCode: "VT-ROB-ARMI13",
    centerCode: "205ALHP",
    lmsClassId: "lms_armi13",
    courseName: "ARMI13",
    blockType: "ROBOTICS",
    isMakeupClass: 0,
    status: "Running",
    startDate: "2026-10-15",
    endDate: "2027-01-21",
    currentSessionNumber: 4,
    currentSessionDate: "2026-11-22",
    timeSlot: "08:00 - 10:00",
    mainTeacher: "Dương Anh Quang",
    assistantTeacher: "",
    specialEvent: "CP1",
    activeStudentCount: 7,
    teachingStudentCount: 7,
    weeklyOpsJson: JSON.stringify({
      currentSessionNumber: 4,
      sessionDate: "2026-11-22",
      attendanceStatus: "COMPLETED",
      presentCount: 6,
      absentCount: 1,
      unmarkedCount: 0,
      totalActive: 7,
      commentWrittenCount: 6,
      commentVerifiedCount: 6,
      commentStatus: "COMPLETED",
      hasSummaryAndHomework: true,
      summaryMissingSessions: [],
      overdue48hSessions: [],
      checkpoint1Status: "PARTIAL",
      checkpoint2Status: "NOT_DUE",
      checkpointAlerts: [
        {
          milestone: "CP1",
          sessionNumber: 4,
          missingStudentNames: [],
          absentMakeupStudentNames: ["Trần Quốc Bảo"],
          isMakeupPendingOnly: true,
        },
      ],
    }),
    btvnSummaryJson: JSON.stringify({
      latestHomeworkSessionNumber: 0,
      totalStudents: 7,
      notSubmittedCellsCount: 0,
      ungradedCellsCount: 0,
      lowSubmissionWarning: false,
      teachingScoredCellsCount: 0,
      isOutOfSyncWithTeaching: false,
      missingSessionsList: [],
    }),
    spckAuditJson: JSON.stringify({
      inSpckWindow: false,
      eligible12Plus: false,
      sessionsChecked: [],
      missingItems: [],
      session14EvalComplete: false,
      session14LettersCount: 0,
    }),
    spckTasksJson: JSON.stringify({
      eligibleGt9: false,
      taskStatus: "NOT_DUE",
      taskCount: 0,
      totalWeightPercent: 0,
      assignedStudentCount: 0,
      lastSyncedAt: null,
    }),
    earlyWarningsJson: "[]",
    lmsReportCardSnapshotJson: "{}",
    btvnSyncStatus: "IDLE",
    btvnSyncedAt: "",
    btvnLastError: "",
    spckTasksSyncStatus: "IDLE",
    spckTasksSyncedAt: "",
    spckTasksLastError: "",
    lastScannedAt: new Date().toISOString(),
    lastError: "",
  });
  closeDb();

  const testPort = 3094;
  const e2eDistRel = `.next/e2e-test-${testPort}`;
  const e2eDistAbs = path.join(process.cwd(), e2eDistRel);
  const e2eTsconfigRel = `.next/e2e-tsconfig-${testPort}.json`;
  const e2eTsconfigAbs = path.join(process.cwd(), e2eTsconfigRel);
  const nextEnvPath = path.join(process.cwd(), "next-env.d.ts");
  const origNextEnvDts = fs.existsSync(nextEnvPath) ? fs.readFileSync(nextEnvPath) : null;

  let nextServer: ChildProcess | null = null;
  let browser: Awaited<ReturnType<typeof chromium.launch>> | null = null;
  const serverLogs: string[] = [];

  try {
    fs.rmSync(e2eDistAbs, { recursive: true, force: true });
    fs.mkdirSync(e2eDistAbs, { recursive: true });
    const rootTsconfig = JSON.parse(
      fs.readFileSync(path.join(process.cwd(), "tsconfig.json"), "utf8")
    );
    rootTsconfig.compilerOptions = {
      ...(rootTsconfig.compilerOptions || {}),
      paths: { "@/*": ["../src/*"] },
    };
    fs.writeFileSync(e2eTsconfigAbs, JSON.stringify(rootTsconfig, null, 2), "utf8");

    const baseUrl = `http://127.0.0.1:${testPort}`;
    nextServer = spawn(
      process.execPath,
      ["./node_modules/next/dist/bin/next", "dev", "-H", "127.0.0.1", "-p", String(testPort)],
      {
        cwd: process.cwd(),
        env: {
          ...process.env,
          MINDX_NEXT_DIST_DIR: e2eDistRel,
          MINDX_NEXT_TSCONFIG_PATH: e2eTsconfigRel,
          ALLOWED_LOCAL_DIRS: tmpRoot,
          MINDX_ALLOWED_EXTRA_PATHS: tmpRoot,
          MINDX_DATA_DIR: tmpRoot,
          MINDX_DB_PATH: tmpDbPath,
          MINDX_CONFIG_DIR: tmpConfigDir,
          MINDX_RUNNING_CLASSES_PATH: tmpRunningClassesPath,
          MINDX_LMS_CLASS_IDS_PATH: tmpClassIdsPath,
          MINDX_PLAYWRIGHT_AUTH_DIR: tmpPwAuthDir,
          MINDX_TEMP_SUBMISSIONS_DIR: tmpTempSubsDir,
          MINDX_DISABLE_SCHEDULER: "1",
          NEXT_TELEMETRY_DISABLED: "1",
        },
        stdio: ["ignore", "pipe", "pipe"],
      }
    );
    nextServer.stdout?.on("data", (d) => serverLogs.push(String(d)));
    nextServer.stderr?.on("data", (d) => serverLogs.push(String(d)));

    await waitForHttpReady(`${baseUrl}/`, 90000);

    browser = await chromium.launch({ headless: true });
    const screenshotDir = process.env.MINDX_UI_SCREENSHOT_DIR || "";
    if (screenshotDir) {
      fs.mkdirSync(screenshotDir, { recursive: true });
    }

    const consoleErrors: string[] = [];
    const pageErrors: string[] = [];

    for (const theme of ["light", "dark"] as const) {
      const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
      await context.addInitScript("globalThis.__name = globalThis.__name || ((x) => x);");
      await context.addInitScript((t) => {
        try {
          localStorage.setItem("mindx_ui_theme", t);
        } catch {}
      }, theme);
      const page = await context.newPage();
      page.on("console", (msg) => {
        if (msg.type() === "error") {
          const text = msg.text();
          // Ignore aborted SSE stream errors & intentional mock 500/503 resource statuses
          if (!text.includes("net::ERR_ABORTED") && !text.includes("Failed to load resource")) {
            consoleErrors.push(`[${theme}] ${text}`);
          }
        }
      });
      page.on("pageerror", (err) => {
        pageErrors.push(`[${theme}] ${err.message}`);
      });

      // 1. Desktop 1280x800 & 1440x900 audit across ALL 10 routes
      for (const route of ROUTES) {
        for (const vp of [
          { width: 1280, height: 800 },
          { width: 1440, height: 900 },
        ]) {
          await page.setViewportSize(vp);
          await page.goto(`${baseUrl}${route.path}`, {
            waitUntil: "domcontentloaded",
            timeout: 45000,
          });
          await page.evaluate(
            (t) => document.documentElement.setAttribute("data-theme", t),
            theme
          );
          await page.waitForTimeout(750);

          const audit = await page.evaluate((expectedHref) => {
            const canvas = document.createElement("canvas");
            canvas.width = 1;
            canvas.height = 1;
            const ctx = canvas.getContext("2d", { willReadFrequently: true })!;
            type Rgba = { r: number; g: number; b: number; a: number };
            const parseRgba = (str: string): Rgba | null => {
              if (!str || str === "transparent") return null;
              ctx.clearRect(0, 0, 1, 1);
              ctx.fillStyle = str;
              ctx.fillRect(0, 0, 1, 1);
              const d = ctx.getImageData(0, 0, 1, 1).data;
              return { r: d[0], g: d[1], b: d[2], a: d[3] / 255 };
            };
            const blendOver = (fg: Rgba, bg: Rgba): Rgba => ({
              r: Math.round(fg.r * fg.a + bg.r * (1 - fg.a)),
              g: Math.round(fg.g * fg.a + bg.g * (1 - fg.a)),
              b: Math.round(fg.b * fg.a + bg.b * (1 - fg.a)),
              a: 1,
            });
            const relLum = (c: { r: number; g: number; b: number }) => {
              const lin = [c.r, c.g, c.b].map((v) => {
                const s = v / 255;
                return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
              });
              return 0.2126 * lin[0] + 0.7152 * lin[1] + 0.0722 * lin[2];
            };
            const contrastRatio = (a: Rgba, b: Rgba) => {
              const fg = a.a < 0.99 ? blendOver(a, b) : a;
              const l1 = relLum(fg);
              const l2 = relLum(b);
              return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
            };
            const getEffectiveBg = (el: Element | null): Rgba => {
              const layers: Rgba[] = [];
              let cur: Element | null = el;
              let base: Rgba = { r: 255, g: 255, b: 255, a: 1 };
              while (cur) {
                const cs = getComputedStyle(cur);
                const bg = parseRgba(cs.backgroundColor);
                if (bg && bg.a > 0.01) {
                  if (bg.a >= 0.99) {
                    base = { r: bg.r, g: bg.g, b: bg.b, a: 1 };
                    break;
                  }
                  layers.push(bg);
                }
                cur = cur.parentElement;
              }
              let acc = base;
              for (let i = layers.length - 1; i >= 0; i--) {
                acc = blendOver(layers[i], acc);
              }
              return acc;
            };

            const overflow = document.documentElement.scrollWidth - window.innerWidth;
            const header = document.querySelector("header.mindx-navbar") as HTMLElement | null;
            const headerHeight = header
              ? Number(header.getBoundingClientRect().height.toFixed(1))
              : 999;

            const desktopNav =
              document.querySelector('header.mindx-navbar nav[aria-label="Điều hướng chính"]') ||
              document.querySelector("header.mindx-navbar nav");
            const visibleNavLinks = desktopNav
              ? Array.from(desktopNav.querySelectorAll("a")).filter((a) => {
                  const r = a.getBoundingClientRect();
                  return r.width > 0 && r.height > 0;
                })
              : [];
            const firstTop =
              visibleNavLinks.length > 0 ? visibleNavLinks[0].getBoundingClientRect().top : 0;
            const tallNavLinks = visibleNavLinks
              .filter((a) => a.getBoundingClientRect().height > 60)
              .map(
                (a) =>
                  `${(a.textContent || "").trim()} (${Math.round(a.getBoundingClientRect().height)}px)`
              );
            const wrappedNavLinks = visibleNavLinks
              .filter((a) => Math.abs(a.getBoundingClientRect().top - firstTop) > 4)
              .map(
                (a) =>
                  `${(a.textContent || "").trim()} (top=${Math.round(a.getBoundingClientRect().top)} vs ${Math.round(firstTop)})`
              );

            const visibleHeaderControls = header
              ? Array.from(header.querySelectorAll("a, button")).filter((el) => {
                  const r = el.getBoundingClientRect();
                  return r.width > 0 && r.height > 0;
                })
              : [];
            let maxHeaderRight = 0;
            const clippedHeaderControls: string[] = [];
            for (const el of visibleHeaderControls) {
              const r = el.getBoundingClientRect();
              if (r.right > maxHeaderRight) maxHeaderRight = r.right;
              if (r.right > window.innerWidth + 1 || r.left < -1) {
                clippedHeaderControls.push(
                  `${(el.textContent || "").trim().slice(0, 24)} (left=${Math.round(r.left)}, right=${Math.round(r.right)}/${window.innerWidth})`
                );
              }
            }

            const mobileToggle = document.querySelector(
              '[data-testid="navbar-mobile-menu-toggle"]'
            ) as HTMLElement | null;
            const mobileToggleRect = mobileToggle ? mobileToggle.getBoundingClientRect() : null;
            const mobileToggleVisibleOnDesktop = Boolean(
              mobileToggleRect && mobileToggleRect.width > 0 && mobileToggleRect.height > 0
            );

            const activeLink =
              expectedHref === null
                ? null
                : (document.querySelector(
                    expectedHref === "/syllabus-config"
                      ? `header.mindx-navbar a[href="/syllabus-config"]`
                      : `header.mindx-navbar nav[aria-label="Điều hướng chính"] a.mindx-nav-link-active, header.mindx-navbar nav a.mindx-nav-link-active`
                  ) as HTMLElement | null);

            const activeBg = activeLink ? getComputedStyle(activeLink).backgroundColor : "";
            const activeFg = activeLink ? getComputedStyle(activeLink).color : "";
            const activeRatio =
              activeLink && activeBg && activeFg
                ? contrastRatio(parseRgba(activeFg)!, parseRgba(activeBg)!)
                : 0;

            const lowContrastHeadings: string[] = [];
            for (const h of Array.from(document.querySelectorAll("main h1, main h2")).slice(0, 5)) {
              const cs = getComputedStyle(h);
              if (cs.display === "none" || cs.visibility === "hidden") continue;
              const fg = parseRgba(cs.color);
              const bg = getEffectiveBg(h);
              if (fg && bg) {
                const cr = contrastRatio(fg, bg);
                if (cr < 4.5) {
                  lowContrastHeadings.push(
                    `${h.tagName}("${(h.textContent || "").trim().slice(0, 30)}"): ${cr.toFixed(2)}`
                  );
                }
              }
            }

            const hero = document.querySelector(".mindx-hero") as HTMLElement | null;
            const heroBg = hero ? getComputedStyle(hero).backgroundColor : null;

            return {
              overflow,
              headerHeight,
              visibleNavCount: visibleNavLinks.length,
              tallNavLinks,
              wrappedNavLinks,
              maxHeaderRight: Number(maxHeaderRight.toFixed(1)),
              clippedHeaderControls,
              mobileToggleVisibleOnDesktop,
              activeBg,
              activeRatio: Number(activeRatio.toFixed(2)),
              lowContrastHeadings,
              heroBg,
            };
          }, route.expectNavHref);

          const vpTag = `[${theme} ${vp.width}x${vp.height}] ${route.path}`;
          assert.ok(
            audit.overflow <= 1,
            `${vpTag} tràn ngang ${audit.overflow}px`
          );
          assert.ok(
            audit.headerHeight <= 60,
            `${vpTag} header.mindx-navbar phải cao <= 60px, nhận được ${audit.headerHeight}px`
          );
          assert.ok(
            audit.visibleNavCount >= 8,
            `${vpTag} desktop nav phải hiển thị đủ >= 8 mục (gồm /google-form), nhận được ${audit.visibleNavCount}`
          );
          assert.deepEqual(
            audit.tallNavLinks,
            [],
            `${vpTag} nav link cao > 60px: ${audit.tallNavLinks.join(", ")}`
          );
          assert.deepEqual(
            audit.wrappedNavLinks,
            [],
            `${vpTag} desktop nav link xuống hàng (|top - firstTop| > 4px): ${audit.wrappedNavLinks.join(", ")}`
          );
          assert.ok(
            audit.maxHeaderRight <= vp.width + 1,
            `${vpTag} nút cuối cùng trên navbar vượt viewport (right=${audit.maxHeaderRight} > ${vp.width})`
          );
          assert.deepEqual(
            audit.clippedHeaderControls,
            [],
            `${vpTag} phần tử trên navbar bị cắt mép: ${audit.clippedHeaderControls.join(", ")}`
          );
          assert.equal(
            audit.mobileToggleVisibleOnDesktop,
            false,
            `${vpTag} nút mobile menu phải ẩn ở viewport >= 1280px`
          );
          if (route.expectNavHref !== null) {
            assert.equal(
              audit.activeBg,
              "rgb(250, 204, 21)",
              `[${theme}] ${route.path} active nav link phải có nền Vàng Neo #facc15, nhận được: ${audit.activeBg}`
            );
            assert.ok(
              audit.activeRatio >= 4.5,
              `[${theme}] ${route.path} active nav link contrast >= 4.5, nhận được ${audit.activeRatio}`
            );
          }
          assert.deepEqual(
            audit.lowContrastHeadings,
            [],
            `[${theme}] ${route.path} tiêu đề h1/h2 thiếu tương phản: ${audit.lowContrastHeadings.join("; ")}`
          );
          if (audit.heroBg) {
            assert.notEqual(
              audit.heroBg,
              "rgba(0, 0, 0, 0)",
              `[${theme}] ${route.path} .mindx-hero phải có background-color đặc tường minh`
            );
          }

          if (theme === "light" && route.path.startsWith("/session-comments")) {
            const neoBorders = await page.evaluate(() => {
              const picker = document.querySelector(".mindx-hero .border-2") as HTMLElement | null;
              const sel = document.querySelector("main select.border-2") as HTMLElement | null;
              return {
                pickerBorder: picker ? getComputedStyle(picker).borderTopColor : null,
                selectBorder: sel ? getComputedStyle(sel).borderTopColor : null,
              };
            });
            assert.equal(
              neoBorders.pickerBorder,
              "rgb(15, 23, 42)",
              "ClassPicker phải giữ viền đen #0f172a"
            );
            assert.equal(
              neoBorders.selectBorder,
              "rgb(15, 23, 42)",
              "Session select phải giữ viền đen #0f172a"
            );
          }

          if (screenshotDir && vp.width === 1440) {
            if (theme === "light") {
              if (
                [
                  "/",
                  "/session-comments",
                  "/homework-grader",
                  "/final-project",
                  "/admin-center",
                  "/google-form",
                ].includes(route.path.split("?")[0])
              ) {
                await page.screenshot({
                  path: path.join(screenshotDir, `v390-${route.name}.png`),
                  fullPage: false,
                });
              }
            } else if (route.path === "/" || route.path === "/google-form") {
              await page.screenshot({
                path: path.join(
                  screenshotDir,
                  route.path === "/"
                    ? "v390-dark-mode-showcase.png"
                    : "v390-dark-google-form.png"
                ),
                fullPage: false,
              });
            }
          }
        }
        console.log(
          `  ✓ [${theme.toUpperCase()}] ${route.path} (${route.label}) PASS (1280×800 & 1440×900)`
        );
      }

      // 2. Responsive < 1280px audit (1024x768 & 390x844)
      for (const respRoute of RESPONSIVE_ROUTES) {
        for (const vp of RESPONSIVE_VIEWPORTS) {
          await auditResponsiveNavbar(page, baseUrl, respRoute, theme, vp);
        }
        console.log(
          `  ✓ [${theme.toUpperCase()}] ${respRoute} responsive <1280px PASS (1024×768 & 390×844)`
        );
      }

      // 3. /google-form interactive audit (error/empty state, MappingConfigModal WCAG AA & fit, 200 simulated rows, QuickClassForm)
      await auditGoogleFormInteractive(page, baseUrl, theme);
      console.log(
        `  ✓ [${theme.toUpperCase()}] /google-form interactive audit PASS (empty/error, MappingConfigModal WCAG AA + fit, 200 rows, QuickClassForm 1280/390)`
      );

      await context.close();
    }

    assert.deepEqual(consoleErrors, [], `Có lỗi console.error: ${consoleErrors.join(" | ")}`);
    assert.deepEqual(pageErrors, [], `Có lỗi pageerror: ${pageErrors.join(" | ")}`);
    console.log(
      "\n✅ TẤT CẢ 10/10 TRANG NEO-BRUTALISM SÁNG/TỐI + RESPONSIVE (<1280px) + /google-form INTERACTIVE ĐỀU ĐẠT 100%!"
    );
  } catch (err) {
    if (serverLogs.length > 0) {
      console.error("\n--- NEXT DEV SERVER LOGS (LAST 25 LINES) ---");
      console.error(serverLogs.join("").split(/\r?\n/).slice(-25).join("\n"));
    }
    throw err;
  } finally {
    if (browser) await browser.close().catch(() => {});
    killProcessTree(nextServer);
    closeDb();
    try {
      if (origNextEnvDts !== null) {
        fs.writeFileSync(nextEnvPath, origNextEnvDts);
      }
      fs.rmSync(e2eDistAbs, { recursive: true, force: true });
      fs.rmSync(e2eTsconfigAbs, { force: true });
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    } catch {}
  }
}

main().catch((err) => {
  console.error("❌ KIỂM THỬ v3.9.0 THẤT BẠI:", err);
  process.exit(1);
});
