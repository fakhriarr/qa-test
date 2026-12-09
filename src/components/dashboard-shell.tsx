"use client";

import Link from "next/link";
import { useEffect, useRef, useState, type ReactNode } from "react";
import {
  BrandMark,
  IconBolt,
  IconClose,
  IconDocument,
  IconLogout,
  IconMenu,
  IconOverview,
  IconPlus,
  IconSearch,
  IconServer,
  IconSparkles,
} from "@/components/icons";

export type ActiveNav = "overview" | "generate" | "review" | "automation" | "bug-hunt";

type DashboardShellProps = {
  active: ActiveNav;
  userEmail?: string | null;
  onLogout?: () => void;
  automationBadgeCount?: number;
  generateBadgeCount?: number;
  containContentScroll?: boolean;
  children: ReactNode;
};

export default function DashboardShell({
  active,
  userEmail,
  onLogout,
  automationBadgeCount,
  generateBadgeCount,
  containContentScroll = false,
  children,
}: DashboardShellProps) {
  const [mobileNavOpen, setMobileNavOpen] = useState(false);
  const menuButtonRef = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    if (!mobileNavOpen) return;
    function onKeyDown(event: KeyboardEvent) {
      if (event.key === "Escape") {
        setMobileNavOpen(false);
        menuButtonRef.current?.focus();
      }
    }
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [mobileNavOpen]);

  const workspaceLabel = userEmail ? userEmail.split("@")[0] : "QA Workspace";
  const showAutoBadge = typeof automationBadgeCount === "number" && automationBadgeCount > 0;
  const showGenBadge = typeof generateBadgeCount === "number" && generateBadgeCount > 0;
  const showAutomationAction = active === "generate" || active === "review";

  const sidebarLinkBase =
    "flex items-center gap-[10px] px-[12px] py-[10px] rounded-md text-ink-secondary text-[0.86rem] font-medium no-underline transition-[background-color,color] duration-150 hover:bg-surface-hover hover:text-ink aria-[current=page]:bg-brand-soft aria-[current=page]:text-brand aria-[current=page]:font-[650] max-md:min-h-[44px]";
  const countPillClass =
    "inline-flex items-center justify-center min-w-[22px] h-[20px] px-[6px] rounded-full bg-coral-badge text-white text-[0.7rem] font-semibold leading-none tabular-nums";

  return (
    <div className={`flex flex-col bg-surface ${containContentScroll ? "h-dvh overflow-clip [contain:paint]" : "min-h-screen"}`}>
      <a
        className="sr-only focus:not-sr-only focus:fixed focus:top-[12px] focus:left-[12px] focus:z-[100] focus:px-[14px] focus:py-[8px] focus:rounded-md focus:bg-brand focus:text-white focus:font-semibold focus:no-underline"
        href="#main-content"
      >
        Lewati ke konten utama
      </a>

      <header className="sticky top-0 z-40 shrink-0 h-[var(--topbar-h)] px-[24px] max-md:px-[14px] flex items-center justify-between gap-[16px] bg-surface border-b border-border">
        <div className="flex items-center gap-[28px] min-w-0">
          <button
            ref={menuButtonRef}
            type="button"
            className="icon-button hidden max-lg:inline-flex"
            aria-label={mobileNavOpen ? "Tutup menu navigasi" : "Buka menu navigasi"}
            aria-expanded={mobileNavOpen}
            aria-controls="app-sidebar"
            onClick={() => setMobileNavOpen(current => !current)}
          >
            {mobileNavOpen ? <IconClose size={20} /> : <IconMenu size={20} />}
          </button>

          <Link className="inline-flex items-center gap-[10px] no-underline text-ink flex-none" href="/">
            <BrandMark size={36} />
            <span className="text-[1.05rem] font-medium tracking-[-0.01em]">Dashboard</span>
          </Link>
        </div>

        <div className="flex items-center gap-[10px] min-w-0">
          {userEmail && (
            <span className="inline-flex items-center gap-[7px] max-w-[240px] px-[11px] py-[6px] rounded-full border border-border bg-surface-subtle text-ink-secondary text-[0.78rem] max-md:hidden" title={userEmail}>
              <span className="w-[7px] h-[7px] rounded-full bg-done-solid flex-none" aria-hidden="true" />
              <span className="overflow-hidden text-ellipsis whitespace-nowrap">{userEmail}</span>
            </span>
          )}
          {onLogout ? (
            <button type="button" className="button button-quiet button-sm" onClick={onLogout}>
              <IconLogout size={15} />
              <span>Keluar</span>
            </button>
          ) : (
            <Link className="button button-quiet button-sm" href="/">Ringkasan</Link>
          )}
        </div>
      </header>

      <div className={`flex-1 grid grid-cols-[var(--sidebar-w)_minmax(0,1fr)] max-lg:grid-cols-1 ${containContentScroll ? "min-h-0 grid-rows-[minmax(0,1fr)]" : "min-h-[calc(100vh-var(--topbar-h))]"}`}>
        {mobileNavOpen && (
          <div
            className="sidebar-backdrop"
            aria-hidden="true"
            onClick={() => setMobileNavOpen(false)}
          />
        )}

        <aside
          id="app-sidebar"
          className={`app-sidebar ${mobileNavOpen ? "is-open" : ""}`}
          aria-label="Menu samping"
        >
          <div className="flex flex-col gap-[18px]">
            <div className="flex items-center gap-[11px] px-[12px] py-[11px] rounded-[12px] border border-border bg-surface-subtle min-w-0">
              <span className="w-[34px] h-[34px] rounded-[9px] bg-[#2b3445] text-white text-[0.78rem] font-semibold grid place-items-center flex-none" aria-hidden="true">QA</span>
              <div className="flex flex-col min-w-0 leading-[1.3]">
                <strong className="text-[0.84rem] font-[650] text-ink overflow-hidden text-ellipsis whitespace-nowrap">{workspaceLabel}</strong>
                <span className="text-[0.74rem] text-muted overflow-hidden text-ellipsis whitespace-nowrap" title={userEmail ?? "Akun internal"}>{userEmail ?? "Workspace internal"}</span>
              </div>
            </div>

            <nav className="flex flex-col gap-[4px]" aria-label="Alur utama">
              <Link
                className={sidebarLinkBase}
                href="/"
                aria-current={active === "overview" ? "page" : undefined}
                onClick={() => setMobileNavOpen(false)}
              >
                <IconOverview size={17} />
                <span className="flex-1 min-w-0">Overview</span>
              </Link>
              <Link
                className={sidebarLinkBase}
                href="/permintaan/baru"
                aria-current={active === "generate" ? "page" : undefined}
                onClick={() => setMobileNavOpen(false)}
              >
                <IconDocument size={17} />
                <span className="flex-1 min-w-0">Test Case</span>
                {showGenBadge && <span className={countPillClass}>{generateBadgeCount}</span>}
              </Link>
              <Link
                className={sidebarLinkBase}
                href="/permintaan/review"
                aria-current={active === "review" ? "page" : undefined}
                onClick={() => setMobileNavOpen(false)}
              >
                <IconSearch size={17} />
                <span className="flex-1 min-w-0">Test Case Review</span>
              </Link>
              <Link
                className={sidebarLinkBase}
                href="/testing"
                aria-current={active === "automation" ? "page" : undefined}
                onClick={() => setMobileNavOpen(false)}
              >
                <IconBolt size={17} />
                <span className="flex-1 min-w-0">Testing</span>
                {showAutoBadge && <span className={countPillClass}>{automationBadgeCount}</span>}
              </Link>
              <Link
                className={sidebarLinkBase}
                href="/bug-hunt"
                aria-current={active === "bug-hunt" ? "page" : undefined}
                onClick={() => setMobileNavOpen(false)}
              >
                <IconSearch size={17} />
                <span className="flex-1 min-w-0">Bug Hunt</span>
              </Link>
            </nav>
          </div>

          <div className="p-[16px] rounded-lg bg-gradient-to-br from-[#f3f8ff] to-[#e7f0ff] border border-[#dbeafe] flex flex-col gap-[8px]">
            <div className="flex items-center justify-between gap-[8px]">
              <strong className="text-[0.88rem] text-ink">{showAutomationAction ? "Alur Automation" : "Generate Test Case"}</strong>
              <span className="text-brand inline-flex" aria-hidden="true"><IconSparkles size={18} /></span>
            </div>
            <p className="m-0 text-[0.76rem] leading-[1.45] text-ink-secondary">
              {showAutomationAction
                ? "Jalankan test case dari dashboard atau unggahan dan pantau hasil per case."
                : "Pindai URL publik, atur fokus & larangan, lalu siapkan dokumen test case."}
            </p>
            <Link
              className="button button-primary w-full mt-[4px]"
              href={showAutomationAction ? "/testing" : "/permintaan/baru"}
              onClick={() => setMobileNavOpen(false)}
            >
              {showAutomationAction ? (
                <>
                  <IconBolt size={15} />
                  <span>Buka Automation</span>
                </>
              ) : (
                <>
                  <IconPlus size={15} />
                  <span>Buat Test Case</span>
                </>
              )}
            </Link>
          </div>
        </aside>

        <main id="main-content" className={`min-w-0 pt-[26px] px-[32px] max-lg:pt-[20px] max-lg:px-[20px] max-md:pt-[16px] max-md:px-[14px] bg-surface focus:outline-none ${containContentScroll ? "flex min-h-0 flex-col pb-[16px]" : "pb-[56px] max-lg:pb-[48px] max-md:pb-[40px]"}`} tabIndex={-1}>
          {children}
        </main>
      </div>
    </div>
  );
}
