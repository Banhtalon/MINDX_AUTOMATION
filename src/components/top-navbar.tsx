"use client";

import React, { useEffect, useLayoutEffect, useState } from "react";
import Link from "next/link";
import { usePathname } from "next/navigation";
import { APP_VERSION_LABEL } from "@/lib/app-version";

const NAV_ITEMS = [
  { href: "/", label: "Tổng quan" },
  { href: "/classroom-manager", label: "⭐ Quản lý Giờ học" },
  { href: "/session-comments", label: "Nhận xét buổi học" },
  { href: "/homework-grader", label: "Phiếu điểm & BTVN" },
  { href: "/final-project", label: "Upload SPCK" },
  { href: "/demo-day", label: "🎤 Thi Demo" },
  { href: "/admin-center", label: "🛡️ Quản lý Cơ sở" },
  { href: "/google-form", label: "📝 Google Form" },
];

export function TopNavbar() {
  const pathname = usePathname();
  const [theme, setTheme] = useState<"light" | "dark">("light");
  const [mobileMenuOpen, setMobileMenuOpen] = useState(false);

  useLayoutEffect(() => {
    try {
      const saved = window.localStorage.getItem("mindx_ui_theme");
      const initial = saved === "dark" || saved === "light" ? saved : "light";
      setTheme(initial);
      document.documentElement.setAttribute("data-theme", initial);
    } catch {
      document.documentElement.setAttribute("data-theme", "light");
    }

    const observer = new MutationObserver(() => {
      const attr = document.documentElement.getAttribute("data-theme");
      if (attr === "dark" || attr === "light") {
        setTheme(attr);
      }
    });
    observer.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ["data-theme"],
    });
    return () => observer.disconnect();
  }, []);

  useEffect(() => {
    setMobileMenuOpen(false);
  }, [pathname]);

  useEffect(() => {
    if (!mobileMenuOpen) return;
    const onKeyDown = (ev: KeyboardEvent) => {
      if (ev.key === "Escape") {
        setMobileMenuOpen(false);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [mobileMenuOpen]);

  const toggleTheme = () => {
    const next = theme === "light" ? "dark" : "light";
    setTheme(next);
    try {
      window.localStorage.setItem("mindx_ui_theme", next);
    } catch {
      // ignore storage errors
    }
    document.documentElement.setAttribute("data-theme", next);
  };

  const isSettingsActive = Boolean(pathname?.startsWith("/syllabus-config"));

  return (
    <header className="mindx-navbar sticky top-0 z-50 transition-colors">
      <div className="max-w-[1440px] mx-auto px-2.5 sm:px-3 2xl:px-5 h-14 flex items-center justify-between gap-1.5 xl:gap-2">
        <Link href="/" className="flex items-center gap-1.5 group shrink-0 min-w-0">
          <span className="text-[13px] xl:text-[13.5px] 2xl:text-[15px] font-black tracking-tight flex items-center gap-1.5 whitespace-nowrap">
            <span className="inline-flex items-center justify-center w-6 h-6 rounded-md bg-[#facc15] border-2 border-[#0f172a] shadow-[1.5px_1.5px_0_#0f172a] text-[#0f172a] text-xs shrink-0">
              ⚡
            </span>
            {/* Single-source version label derived from package.json via src/lib/app-version.ts */}
            <span className="mindx-brand-text whitespace-nowrap">
              MindX Bot {APP_VERSION_LABEL}
            </span>
          </span>
        </Link>

        <div className="flex items-center gap-1 xl:gap-1.5 shrink-0">
          <nav
            aria-label="Điều hướng chính"
            className="hidden xl:flex items-center gap-0.5 2xl:gap-1 text-[11.5px] 2xl:text-[12.5px] font-bold"
          >
            {NAV_ITEMS.map((item) => {
              const isActive =
                item.href === "/"
                  ? pathname === "/"
                  : Boolean(pathname?.startsWith(item.href));
              return (
                <Link
                  key={item.href}
                  href={item.href}
                  className={`mindx-nav-link px-1.5 2xl:px-2 py-1.5 rounded-lg whitespace-nowrap leading-none transition-all ${
                    isActive ? "mindx-nav-link-active" : ""
                  }`}
                >
                  {item.label}
                </Link>
              );
            })}
          </nav>

          <div className="flex items-center gap-1.5 shrink-0">
            <button
              type="button"
              data-testid="navbar-mobile-menu-toggle"
              aria-expanded={mobileMenuOpen}
              aria-controls="mindx-mobile-nav-panel"
              aria-label={mobileMenuOpen ? "Đóng menu điều hướng" : "Mở menu điều hướng"}
              onClick={() => setMobileMenuOpen((prev) => !prev)}
              className={`xl:hidden mindx-theme-toggle px-2.5 py-1 rounded-lg text-xs font-extrabold inline-flex items-center gap-1 whitespace-nowrap transition-all cursor-pointer ${
                mobileMenuOpen ? "mindx-nav-link-active" : ""
              }`}
            >
              <span>{mobileMenuOpen ? "✕" : "☰"}</span>
              <span>Menu</span>
            </button>

            <Link
              href="/syllabus-config"
              title="Cài đặt Giáo trình & Bộ Thẻ Nhận Xét Nhanh"
              className={`mindx-theme-toggle px-2 2xl:px-2.5 py-1 rounded-lg text-xs font-extrabold flex items-center gap-1 whitespace-nowrap transition-all cursor-pointer ${
                isSettingsActive ? "mindx-nav-link-active" : ""
              }`}
            >
              <span>⚙</span>
              <span className="hidden 2xl:inline">Cài đặt</span>
            </Link>

            <button
              type="button"
              onClick={toggleTheme}
              title={
                theme === "light"
                  ? "Chuyển sang giao diện Tối (Dark Mode)"
                  : "Chuyển sang giao diện Sáng (Light Mode)"
              }
              className="mindx-theme-toggle px-2 2xl:px-2.5 py-1 rounded-lg text-xs font-extrabold flex items-center gap-1 whitespace-nowrap transition-all cursor-pointer"
            >
              {theme === "light" ? (
                <>
                  <span>☀️</span>
                  <span className="hidden 2xl:inline">Sáng</span>
                </>
              ) : (
                <>
                  <span>🌙</span>
                  <span className="hidden 2xl:inline">Tối</span>
                </>
              )}
            </button>
          </div>
        </div>
      </div>

      {mobileMenuOpen && (
        <div
          id="mindx-mobile-nav-panel"
          data-testid="navbar-mobile-menu-panel"
          className="xl:hidden border-t-2 border-[#0f172a] dark:border-slate-600 bg-white dark:bg-[#0f172a] shadow-[0_4px_0_#0f172a] dark:shadow-[0_4px_0_#020617]"
        >
          <nav
            aria-label="Điều hướng thu gọn"
            className="max-w-[1440px] mx-auto px-3 py-2.5 grid grid-cols-1 sm:grid-cols-2 gap-1.5 text-xs font-bold"
          >
            {NAV_ITEMS.map((item) => {
              const isActive =
                item.href === "/"
                  ? pathname === "/"
                  : Boolean(pathname?.startsWith(item.href));
              return (
                <Link
                  key={item.href}
                  href={item.href}
                  onClick={() => setMobileMenuOpen(false)}
                  className={`mindx-nav-link px-3 py-2 rounded-lg whitespace-nowrap transition-all ${
                    isActive ? "mindx-nav-link-active" : ""
                  }`}
                >
                  {item.label}
                </Link>
              );
            })}
          </nav>
        </div>
      )}
    </header>
  );
}

