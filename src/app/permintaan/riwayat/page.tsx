"use client";

import Link from "next/link";
import { useEffect, useState } from "react";
import type { JobListResponse } from "@/contracts";
import { apiRequest, errorText } from "@/components/api-client";
import { jobToRow, type UnifiedRow } from "@/components/dashboard-activity";
import DashboardActivityTable from "@/components/dashboard-activity-table";
import DashboardShell from "@/components/dashboard-shell";
import { IconFilter, IconPlus, IconRefresh, IconSearch } from "@/components/icons";
import SessionGate, { type SessionContext } from "@/components/session-gate";

type HistoryState =
  | { status: "loading" }
  | { status: "error"; message: string }
  | { status: "ready"; rows: UnifiedRow[] };

type StatusFilter = "all" | UnifiedRow["bucket"];

const statusFilters: { key: StatusFilter; label: string }[] = [
  { key: "all", label: "Semua status" },
  { key: "active", label: "Aktif" },
  { key: "not_started", label: "Belum dikirim" },
  { key: "done", label: "Selesai" },
  { key: "problem", label: "Bermasalah" },
];

export default function TestCaseHistoryPage() {
  return <SessionGate>{context => <TestCaseHistory context={context} />}</SessionGate>;
}

function TestCaseHistory({ context }: { context: SessionContext }) {
  const { user, signal, onAuthFailure, onLogout } = context;
  const [state, setState] = useState<HistoryState>({ status: "loading" });
  const [attempt, setAttempt] = useState(0);
  const [query, setQuery] = useState("");
  const [statusFilter, setStatusFilter] = useState<StatusFilter>("all");
  const [pageSize, setPageSize] = useState(10);
  const [page, setPage] = useState(1);

  useEffect(() => {
    const controller = new AbortController();
    const requestSignal = AbortSignal.any([signal, controller.signal]);
    void apiRequest<JobListResponse>("/jobs", { signal: requestSignal }).then(({ jobs }) => {
      if (requestSignal.aborted) return;
      const rows = jobs.map(jobToRow).sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt));
      setState({ status: "ready", rows });
    }).catch(error => {
      if (requestSignal.aborted || onAuthFailure(error)) return;
      setState({ status: "error", message: errorText(error) });
    });
    return () => controller.abort();
  }, [attempt, signal, onAuthFailure]);

  function reload() {
    setState({ status: "loading" });
    setPage(1);
    setAttempt(previous => previous + 1);
  }

  const rows = state.status === "ready" ? state.rows : [];
  const needle = query.trim().toLowerCase();
  const matchingSearch = rows.filter(row =>
    [row.title, row.subtitle, row.statusLabel, ...row.tags].join(" ").toLowerCase().includes(needle),
  );
  const statusCounts = { all: matchingSearch.length, active: 0, not_started: 0, done: 0, problem: 0 };
  for (const row of matchingSearch) statusCounts[row.bucket] += 1;
  const filtered = statusFilter === "all" ? matchingSearch : matchingSearch.filter(row => row.bucket === statusFilter);
  const pageCount = pageSize === 0 ? 1 : Math.max(1, Math.ceil(filtered.length / pageSize));
  const currentPage = Math.min(page, pageCount);
  const offset = (currentPage - 1) * pageSize;
  const visible = pageSize === 0 ? filtered : filtered.slice(offset, offset + pageSize);

  return (
    <DashboardShell active="generate" userEmail={user.email} onLogout={onLogout}>
      <section className="page-header" aria-labelledby="test-case-history-title">
        <div className="page-header-copy">
          <h1 id="test-case-history-title">Riwayat Test Case</h1>
        </div>
        <div className="page-header-actions">
          <Link className="button button-primary" href="/permintaan/baru">
            <IconPlus size={15} />
            <span>Generate Test Case</span>
          </Link>
        </div>
      </section>

      <section className="bg-surface border border-border rounded-lg shadow-xs overflow-hidden" aria-label="Daftar Test Case">
        <div className="flex items-center justify-between gap-[12px] flex-wrap px-[12px] py-[12px] max-md:p-[8px] border-b border-border">
          <div className="relative flex-[1_1_260px] min-w-0 max-md:basis-full">
            <IconSearch size={16} className="absolute left-[12px] top-1/2 -translate-y-1/2 text-muted pointer-events-none" />
            <label className="visually-hidden" htmlFor="test-case-history-search">Cari Test Case</label>
            <input
              id="test-case-history-search"
              className="input !pl-[36px]"
              type="search"
              placeholder="Cari URL target atau status…"
              value={query}
              onChange={event => {
                setQuery(event.target.value);
                setPage(1);
              }}
            />
          </div>
          <div className="flex items-center gap-[8px] flex-wrap max-md:w-full">
            <div className="relative inline-flex items-center">
              <IconFilter size={15} className="absolute left-[10px] text-muted pointer-events-none" />
              <label className="visually-hidden" htmlFor="test-case-history-status">Filter status</label>
              <select
                id="test-case-history-status"
                className="input select !min-h-[36px] !py-[6px] !pl-[30px] !w-auto text-[0.8rem]"
                value={statusFilter}
                onChange={event => {
                  setStatusFilter(event.target.value as StatusFilter);
                  setPage(1);
                }}
              >
                {statusFilters.map(({ key, label }) => (
                  <option key={key} value={key}>
                    {label}{state.status === "ready" ? ` (${statusCounts[key]})` : ""}
                  </option>
                ))}
              </select>
            </div>
            <div className="inline-flex items-center gap-[6px]">
              <label className="text-[0.8rem] text-muted" htmlFor="test-case-history-page-size">Tampil</label>
              <select
                id="test-case-history-page-size"
                className="input select !min-h-[36px] !py-[6px] !w-auto min-w-[72px] text-[0.8rem]"
                value={pageSize}
                onChange={event => {
                  setPageSize(Number(event.target.value));
                  setPage(1);
                }}
              >
                <option value={10}>10</option>
                <option value={25}>25</option>
                <option value={50}>50</option>
                <option value={0}>Semua</option>
              </select>
            </div>
            <button type="button" className="button button-quiet button-sm" aria-label="Muat ulang riwayat" onClick={reload} disabled={state.status === "loading"}>
              <IconRefresh size={15} />
            </button>
          </div>
        </div>

        {state.status === "loading" && <div className="empty-box" role="status">Memuat riwayat Test Case…</div>}
        {state.status === "error" && (
          <div className="empty-box">
            <p role="alert">{state.message}</p>
            <button className="button button-quiet" type="button" onClick={reload}>
              Coba lagi
            </button>
          </div>
        )}
        {state.status === "ready" && rows.length === 0 && <div className="empty-box">Belum ada Test Case yang dibuat.</div>}
        {state.status === "ready" && rows.length > 0 && (
          <>
            {visible.length > 0 ? (
              <DashboardActivityTable rows={visible} caption="Daftar Test Case milik akun aktif" />
            ) : (
              <div className="empty-box">
                <strong>Tidak ada Test Case yang cocok</strong>
                <button type="button" className="button button-quiet" onClick={() => {
                  setQuery("");
                  setStatusFilter("all");
                  setPage(1);
                }}>
                  Bersihkan filter
                </button>
              </div>
            )}
            <div className="flex items-center justify-between gap-[12px] flex-wrap px-[20px] py-[13px] border-t border-border bg-surface-subtle">
              <p className="m-0 text-muted text-[0.78rem] tabular-nums" role="status" aria-atomic="true">
                {visible.length > 0
                  ? `Menampilkan ${offset + 1}–${offset + visible.length} dari ${filtered.length} Test Case.`
                  : "Menampilkan 0 Test Case."}
              </p>
              {pageCount > 1 && (
                <nav className="flex items-center gap-[8px] flex-wrap" aria-label="Halaman riwayat Test Case">
                  <button type="button" className="button button-quiet button-sm" disabled={currentPage === 1} onClick={() => setPage(currentPage - 1)}>
                    Sebelumnya
                  </button>
                  <span className="text-muted text-[0.78rem] tabular-nums">{currentPage} / {pageCount}</span>
                  <button type="button" className="button button-quiet button-sm" disabled={currentPage === pageCount} onClick={() => setPage(currentPage + 1)}>
                    Berikutnya
                  </button>
                </nav>
              )}
            </div>
          </>
        )}
      </section>
    </DashboardShell>
  );
}
