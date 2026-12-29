"use client";

import Link from "next/link";
import { useEffect, useState } from "react";
import type { JobListResponse } from "@/contracts";
import { TextField } from "@/components/affect/text-field";
import { Card } from "@/components/affect/card";
import { Pagination } from "@/components/affect/pagination";
import { Select } from "@/components/affect/select";
import { apiRequest, errorText } from "@/components/api-client";
import { jobToRow, type UnifiedRow } from "@/components/dashboard-activity";
import { Button } from "@/components/affect/button";
import { ButtonLink } from "@/components/affect/button-link";
import { EmptyState } from "@/components/affect/empty-state";
import ActivitySkeleton from "@/components/activity-skeleton";
import DashboardActivityTable from "@/components/dashboard-activity-table";
import DashboardShell from "@/components/dashboard-shell";
import { IconPlus, IconRefresh, IconSearch } from "@/components/icons";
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
          <ButtonLink size="lg" icon={<IconPlus size={15} />} href="/permintaan/baru">

            Generate Test Case
          </ButtonLink>
        </div>
      </section>

      <Card as="section" style={{ gap: 0, padding: 0, overflow: "hidden" }} aria-label="Daftar Test Case">
        <div className="flex items-center justify-between gap-[12px] flex-wrap px-[12px] py-[12px] max-md:p-[8px] border-b border-border">
          <TextField
            id="test-case-history-search"
            className="flex-[1_1_260px] min-w-0 max-md:basis-full"
            type="search"
            aria-label="Cari Test Case"
            prefix={<IconSearch size={16} />}
            clearable
            placeholder="Cari URL target atau status…"
            value={query}
            onChange={event => {
              setQuery(event.target.value);
              setPage(1);
            }}
          />
          <div className="flex items-center gap-[8px] flex-wrap max-md:w-full">
            <div className="inline-flex items-center gap-[6px]">
              <label className="text-[12px] text-muted" htmlFor="test-case-history-status">Status</label>
              <Select
                id="test-case-history-status"
                className="w-auto min-w-[150px]"
                value={statusFilter}
                onChange={value => {
                  setStatusFilter(value as StatusFilter);
                  setPage(1);
                }}
                options={statusFilters.map(({ key, label }) => ({ value: key, label: `${label}${state.status === "ready" ? ` (${statusCounts[key]})` : ""}` }))}
              />
            </div>
            <div className="inline-flex items-center gap-[6px]">
              <label className="text-[12px] text-muted" htmlFor="test-case-history-page-size">Tampil</label>
              <Select
                id="test-case-history-page-size"
                className="w-auto min-w-[72px]"
                value={String(pageSize)}
                onChange={value => {
                  setPageSize(Number(value));
                  setPage(1);
                }}
                options={[{ value: "10", label: "10" }, { value: "25", label: "25" }, { value: "50", label: "50" }, { value: "0", label: "Semua" }]}
              />
            </div>
            <Button
              variant="secondary"
              size="lg"
              aria-label="Muat ulang riwayat"
              icon={<IconRefresh size={16} />}
              loading={state.status === "loading"}
              onClick={reload}
            />
          </div>
        </div>

        {state.status === "loading" && <ActivitySkeleton label="Memuat riwayat Test Case" />}
        {state.status === "error" && (
          <EmptyState bare style={{ padding: "48px 24px" }} role="alert" title="Riwayat belum dapat dimuat" text={state.message}
            action={<Button variant="secondary" size="lg" onClick={reload}>Coba lagi</Button>} />
        )}
        {state.status === "ready" && rows.length === 0 && (
          <EmptyState bare style={{ padding: "48px 24px" }} title="Belum ada Test Case yang dibuat."
            action={<ButtonLink size="lg" href="/permintaan/baru">Generate Test Case</ButtonLink>} />
        )}
        {state.status === "ready" && rows.length > 0 && (
          <>
            {visible.length > 0 ? (
              <DashboardActivityTable rows={visible} caption="Daftar Test Case milik akun aktif" />
            ) : (
              <EmptyState bare style={{ padding: "48px 24px" }} icon={<IconSearch size={18} />} title="Tidak ada Test Case yang cocok"
                action={<Button variant="secondary" size="lg" onClick={() => {
                  setQuery("");
                  setStatusFilter("all");
                  setPage(1);
                }}>Bersihkan filter</Button>} />
            )}
            {filtered.length > 0 && (
              <Pagination
                className="px-[16px] py-[10px] border-t border-border bg-surface-subtle"
                aria-label="Halaman riwayat Test Case"
                page={currentPage}
                onPageChange={setPage}
                total={filtered.length}
                pageSize={pageSize || filtered.length}
              />
            )}
          </>
        )}
      </Card>
    </DashboardShell>
  );
}
