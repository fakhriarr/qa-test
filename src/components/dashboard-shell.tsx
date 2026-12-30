"use client";

import { ThemeSelect } from "@/components/theme-select";
import Link from "next/link";
import { useEffect, useRef, useState, type ReactNode } from "react";
import { IconButton } from "@/components/affect/icon-button";
import { Avatar } from "@/components/affect/avatar";
import { Card } from "@/components/affect/card";
import { Button } from "@/components/affect/button";
import { ButtonLink } from "@/components/affect/button-link";
import { Badge } from "@/components/affect/badge";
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

  return (
    <div className={`workspace-shell flex flex-col ${containContentScroll ? "h-dvh overflow-clip [contain:paint]" : "min-h-screen"}`}>
      <a
        className="sr-only focus:not-sr-only focus:fixed focus:top-[12px] focus:left-[12px] focus:z-[100] focus:px-[14px] focus:py-[8px] focus:rounded-md focus:bg-primary-fill focus:text-on-primary focus:font-medium focus:no-underline"
        href="#main-content"
      >
        Lewati ke konten utama
      </a>

      <header className="workspace-bar sticky top-0 z-40 shrink-0 h-[var(--topbar-h)] px-[24px] max-md:px-[14px] flex items-center justify-between gap-6 max-lg:gap-3 bg-surface border-b border-border transition-colors has-[.logout-button:hover]:border-danger-border has-[.logout-button:hover]:bg-danger-soft">
        <div className="flex items-center gap-3 min-w-0">
          <IconButton
            ref={menuButtonRef}
            variant="secondary"
            className="!hidden max-lg:!inline-grid"
            label={mobileNavOpen ? "Tutup menu navigasi" : "Buka menu navigasi"}
            icon={mobileNavOpen ? <IconClose size={20} /> : <IconMenu size={20} />}
            aria-expanded={mobileNavOpen}
            aria-controls="app-sidebar"
            onClick={() => setMobileNavOpen(current => !current)}
          />

          <Link aria-label="Dashboard" className="inline-flex items-center gap-[6px] no-underline text-ink flex-none" href="/">
            <BrandMark size={32} />
            <span className="text-[19px] font-semibold tracking-[-0.055em] max-sm:hidden">Dashboard</span>
          </Link>
        </div>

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
          aria-label="Navigasi dashboard"
        >
          <div className="contents max-lg:flex max-lg:flex-col max-lg:gap-5">
            <Card className="lg:!hidden" style={{ flexDirection: "row", alignItems: "center", gap: 10, padding: "10px 12px" }}>
              <Avatar name={workspaceLabel} shape="square" size={32} aria-hidden="true" />
              <div className="flex flex-col min-w-0 leading-[1.3]">
                <strong className="text-[13px] font-medium text-ink overflow-hidden text-ellipsis whitespace-nowrap">{workspaceLabel}</strong>
                <span className="text-[11px] text-muted overflow-hidden text-ellipsis whitespace-nowrap" title={userEmail ?? "Akun internal"}>{userEmail ?? "Workspace internal"}</span>
              </div>
            </Card>

            <nav className="flex gap-1 max-lg:flex-col" aria-label="Alur utama">
              <Link
                className="workspace-link"
                href="/"
                aria-current={active === "overview" ? "page" : undefined}
                onClick={() => setMobileNavOpen(false)}
              >
                <IconOverview size={16} />
                <span className="flex-1 min-w-0">Overview</span>
              </Link>
              <Link
                className="workspace-link"
                href="/permintaan/baru"
                aria-current={active === "generate" ? "page" : undefined}
                onClick={() => setMobileNavOpen(false)}
              >
                <IconDocument size={16} />
                <span className="flex-1 min-w-0">Test Case</span>
                {showGenBadge && <Badge count={generateBadgeCount} />}
              </Link>
              <Link
                className="workspace-link"
                href="/permintaan/review"
                aria-current={active === "review" ? "page" : undefined}
                onClick={() => setMobileNavOpen(false)}
              >
                <IconSearch size={16} />
                <span className="flex-1 min-w-0">Test Case Review</span>
              </Link>
              <Link
                className="workspace-link"
                href="/testing"
                aria-current={active === "automation" ? "page" : undefined}
                onClick={() => setMobileNavOpen(false)}
              >
                <IconBolt size={16} />
                <span className="flex-1 min-w-0">Testing</span>
              </Link>
              <Link
                className="workspace-link"
                href="/bug-hunt"
                aria-current={active === "bug-hunt" ? "page" : undefined}
                onClick={() => setMobileNavOpen(false)}
              >
                <IconSearch size={16} />
                <span className="flex-1 min-w-0">Bug Hunt</span>
              </Link>
            </nav>
          </div>

          <Card className="lg:!hidden" style={{ gap: 8, padding: 14 }}>
            <div className="flex items-center justify-between gap-[8px]">
              <strong className="text-[13px] text-ink">{showAutomationAction ? "Alur Automation" : "Generate Test Case"}</strong>
              <span className="text-brand inline-flex" aria-hidden="true"><IconSparkles size={18} /></span>
            </div>
            <p className="m-0 text-[12px] leading-[1.45] text-ink-secondary">
              {showAutomationAction
                ? "Jalankan test case dari dashboard atau unggahan dan pantau hasil per case."
                : "Pindai URL publik, atur fokus & larangan, lalu siapkan dokumen test case."}
            </p>
            <ButtonLink
              size="lg"
              className="w-full mt-[4px]"
              icon={showAutomationAction ? <IconBolt size={16} /> : <IconPlus size={16} />}
              href={showAutomationAction ? "/testing" : "/permintaan/baru"}
              onClick={() => setMobileNavOpen(false)}
            >
              {showAutomationAction ? "Buka Automation" : "Buat Test Case"}
            </ButtonLink>
          </Card>
        </aside>

        <div className="ml-auto flex items-center gap-[10px] min-w-0">
          {userEmail && (
            <span className="inline-flex items-center gap-[7px] max-w-[180px] max-[1240px]:hidden px-1 text-ink-secondary text-[12px] max-md:hidden" title={userEmail}>
              <span className="w-[7px] h-[7px] rounded-full bg-done-solid flex-none" aria-hidden="true" />
              <span className="overflow-hidden text-ellipsis whitespace-nowrap">{userEmail}</span>
            </span>
          )}
          <ThemeSelect />
          {onLogout ? (
            <Button type="button" variant="primary" className="button-danger logout-button" icon={<IconLogout size={15} />} onClick={onLogout}>
              Keluar
            </Button>
          ) : (
            <ButtonLink variant="secondary" href="/">Ringkasan</ButtonLink>
          )}
        </div>
      </header>

      <main id="main-content" className={`workspace-main flex-1 min-w-0 min-h-0 focus:outline-none ${containContentScroll ? "flex flex-col pb-[16px]" : "pb-[56px] max-lg:pb-[48px] max-md:pb-[40px]"}`} tabIndex={-1}>
        {children}
      </main>
    </div>
  );
}
