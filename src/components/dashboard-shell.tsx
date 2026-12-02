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
  IconServer,
  IconSparkles,
} from "@/components/icons";

export type ActiveNav = "overview" | "generate" | "automation";

type DashboardShellProps = {
  active: ActiveNav;
  userEmail?: string | null;
  onLogout?: () => void;
  automationBadgeCount?: number;
  generateBadgeCount?: number;
  children: ReactNode;
};

export default function DashboardShell({
  active,
  userEmail,
  onLogout,
  automationBadgeCount,
  generateBadgeCount,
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

  return (
    <div className="app-frame">
      <a className="skip-link" href="#main-content">Lewati ke konten utama</a>

      <header className="app-topbar">
        <div className="app-topbar-left">
          <button
            ref={menuButtonRef}
            type="button"
            className="icon-button mobile-menu-btn"
            aria-label={mobileNavOpen ? "Tutup menu navigasi" : "Buka menu navigasi"}
            aria-expanded={mobileNavOpen}
            aria-controls="app-sidebar"
            onClick={() => setMobileNavOpen(current => !current)}
          >
            {mobileNavOpen ? <IconClose size={20} /> : <IconMenu size={20} />}
          </button>

          <Link className="app-brand" href="/">
            <BrandMark size={28} />
            <span className="app-brand-name">Dashboard QA</span>
          </Link>

          <nav className="app-topnav" aria-label="Navigasi utama">
            <Link className="topnav-link" href="/" aria-current={active === "overview" ? "page" : undefined}>
              <IconOverview size={16} />
              <span>Ringkasan</span>
            </Link>
            <Link className="topnav-link" href="/permintaan/baru" aria-current={active === "generate" ? "page" : undefined}>
              <IconSparkles size={16} />
              <span>Generate Test Case</span>
              {showGenBadge && <span className="nav-count-pill">{generateBadgeCount}</span>}
            </Link>
            <Link className="topnav-link" href="/testing" aria-current={active === "automation" ? "page" : undefined}>
              <IconBolt size={16} />
              <span>Automation Testing</span>
              {showAutoBadge && <span className="nav-count-pill">{automationBadgeCount}</span>}
            </Link>
          </nav>
        </div>

        <div className="app-topbar-right">
          {userEmail && (
            <span className="topbar-user-pill" title={userEmail}>
              <span className="topbar-user-dot" aria-hidden="true" />
              <span className="topbar-user-email">{userEmail}</span>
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

      <div className="app-body">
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
          <div className="sidebar-top">
            <div className="workspace-card">
              <span className="workspace-avatar" aria-hidden="true">QA</span>
              <div className="workspace-meta">
                <strong>{workspaceLabel}</strong>
                <span title={userEmail ?? "Akun internal"}>{userEmail ?? "Workspace internal"}</span>
              </div>
            </div>

            <nav className="sidebar-nav" aria-label="Alur utama">
              <Link
                className="sidebar-link"
                href="/"
                aria-current={active === "overview" ? "page" : undefined}
                onClick={() => setMobileNavOpen(false)}
              >
                <IconOverview size={17} />
                <span>Ringkasan</span>
              </Link>
              <Link
                className="sidebar-link"
                href="/permintaan/baru"
                aria-current={active === "generate" ? "page" : undefined}
                onClick={() => setMobileNavOpen(false)}
              >
                <IconDocument size={17} />
                <span>Generate Test Case</span>
                {showGenBadge && <span className="nav-count-pill">{generateBadgeCount}</span>}
              </Link>
              <Link
                className="sidebar-link"
                href="/testing"
                aria-current={active === "automation" ? "page" : undefined}
                onClick={() => setMobileNavOpen(false)}
              >
                <IconBolt size={17} />
                <span>Automation Testing</span>
                {showAutoBadge && <span className="nav-count-pill">{automationBadgeCount}</span>}
              </Link>
              <Link
                className="sidebar-link sidebar-link-sub"
                href="/testing#environments"
                onClick={() => setMobileNavOpen(false)}
              >
                <IconServer size={16} />
                <span>Environment Uji</span>
              </Link>
            </nav>
          </div>

          <div className="sidebar-cta-card">
            <div className="sidebar-cta-head">
              <strong>{active === "generate" ? "Alur Automation" : "Generate Test Case"}</strong>
              <span className="sidebar-cta-spark" aria-hidden="true"><IconSparkles size={18} /></span>
            </div>
            <p>
              {active === "generate"
                ? "Jalankan test case dari dashboard atau unggahan dan pantau hasil per case."
                : "Pindai URL publik, atur fokus & larangan, lalu siapkan dokumen test case."}
            </p>
            <Link
              className="button button-primary sidebar-cta-btn"
              href={active === "generate" ? "/testing" : "/permintaan/baru"}
              onClick={() => setMobileNavOpen(false)}
            >
              {active === "generate" ? (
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

        <main id="main-content" className="app-main" tabIndex={-1}>
          {children}
        </main>
      </div>
    </div>
  );
}
