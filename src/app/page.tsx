"use client";

import Link from "next/link";
import { useCallback, useEffect, useMemo, useState } from "react";
import type { Job, JobListResponse } from "@/contracts";
import { deliverableCatalog, type Draft } from "@/contracts/requests";
import type { TestingRun } from "@/contracts/testing";
import { apiRequest, errorText } from "@/components/api-client";
import { bugHuntClient, type ListedHuntRun } from "@/components/bug-hunt-client";
import { bugHuntToRow, jobToRow, type UnifiedRow } from "@/components/dashboard-activity";
import DashboardActivityTable from "@/components/dashboard-activity-table";
import { formatSharePercent } from "@/components/dashboard-metrics";
import DashboardShell from "@/components/dashboard-shell";
import {
  IconBolt,
  IconFilter,
  IconPlus,
  IconRefresh,
  IconSearch,
  IconSparkles,
  IconSpreadsheet,
} from "@/components/icons";
import SessionGate, { type SessionContext } from "@/components/session-gate";
import { isXlsxFileName } from "@/components/testing-xlsx-client";
import { KpiCard, type Tone } from "@/components/ui";

type StatusFilter = "all" | "active" | "not_started" | "done" | "problem";
type FlowFilter = "all" | UnifiedRow["flow"];

const statusFilters: { key: StatusFilter; label: string }[] = [
  { key: "all", label: "All" },
  { key: "active", label: "Active" },
  { key: "not_started", label: "Draft" },
  { key: "done", label: "Done" },
  { key: "problem", label: "Blocked" },
];

function draftToRow(draft: Draft): UnifiedRow {
  const data = draft.data;
  const labels = (data.deliverables ?? []).map(kind => deliverableCatalog[kind].label);
  const scopeCount = data.scopeUrls?.length ?? 0;
  const scopeText = scopeCount > 0 ? `${scopeCount} URL cakupan` : "Cakupan belum diisi";
  return {
    key: `draft-${draft.draftId}`,
    href: `/permintaan/${draft.draftId}`,
    flow: "generate",
    flowLabel: "Generate Test Case",
    title: data.targetUrl?.trim() || "Draf tanpa URL target",
    subtitle: data.accessRequiresLogin ? `${scopeText} · Perlu login` : scopeText,
    statusLabel: "Draf",
    tone: "neutral",
    bucket: "not_started",
    actionLabel: "Lanjut isi",
    updatedAt: draft.updatedAt,
    tags: labels.length > 0 ? labels : ["Belum pilih output"],
  };
}

function runToRow(run: TestingRun): UnifiedRow {
  const envLabel = run.environmentName || (run.environment === "synthetic_fixture" ? "Fixture sintetis" : "Staging terdaftar");
  const isXlsx = run.sourceKind === "uploaded_xlsx" || isXlsxFileName(run.fileName);
  const tags = [
    ...(isXlsx ? ["XLSX"] : []),
    `${run.counts.passed} lulus`,
    ...(run.counts.failed > 0 ? [`${run.counts.failed} gagal`] : []),
    ...(run.counts.blocked > 0 ? [`${run.counts.blocked} terblokir`] : []),
  ];
  const hasProblems = run.status === "failed" || (run.status === "completed" && run.counts.failed > 0 && run.counts.passed === 0);
  const bucket: Exclude<StatusFilter, "all"> =
    run.status === "running" ? "active"
      : run.status === "created" ? "not_started"
        : hasProblems ? "problem"
          : "done";
  const statusLabel =
    run.status === "running" ? "Berjalan"
      : run.status === "created" ? "Antrean"
        : run.status === "failed" ? "Gagal"
          : run.counts.blocked === run.counts.total && run.counts.total > 0 ? "Terblokir"
            : "Selesai";
  const tone: Tone =
    run.status === "running" ? "active"
      : run.status === "created" ? "neutral"
        : run.status === "failed" || hasProblems ? "problem"
          : run.counts.blocked === run.counts.total && run.counts.total > 0 ? "info"
            : "done";

  return {
    key: `run-${run.runId}`,
    href: `/testing/${run.runId}`,
    flow: "automation",
    flowLabel: "Automation Testing",
    title: run.fileName,
    subtitle: `${envLabel} · ${run.counts.total} test case`,
    statusLabel,
    tone,
    bucket,
    actionLabel: "Buka sesi",
    updatedAt: run.finishedAt ?? run.startedAt ?? run.createdAt,
    tags,
  };
}

export default function Page() {
  return <SessionGate>{context => <DashboardOverview context={context} />}</SessionGate>;
}

function DashboardOverview({ context }: { context: SessionContext }) {
  const { user, signal, onAuthFailure, onLogout } = context;
  const [drafts, setDrafts] = useState<Draft[]>([]);
  const [jobs, setJobs] = useState<Job[]>([]);
  const [runs, setRuns] = useState<TestingRun[]>([]);
  const [huntRuns, setHuntRuns] = useState<ListedHuntRun[]>([]);
  const [runsUnavailable, setRunsUnavailable] = useState(false);
  const [huntRunsUnavailable, setHuntRunsUnavailable] = useState(false);
  const [state, setState] = useState<"loading" | "ready" | "error">("loading");
  const [error, setError] = useState("");
  const [query, setQuery] = useState("");
  const [statusFilter, setStatusFilter] = useState<StatusFilter>("all");
  const [flowFilter, setFlowFilter] = useState<FlowFilter>("all");
  const [pageSize, setPageSize] = useState<number>(10);

  const load = useCallback(async () => {
    setState("loading");
    setError("");
    setRunsUnavailable(false);
    setHuntRunsUnavailable(false);
    try {
      const [draftResult, jobResult, runOutcome, huntOutcome] = await Promise.all([
        apiRequest<{ drafts: Draft[] }>("/drafts", { signal }),
        apiRequest<JobListResponse>("/jobs", { signal }),
        apiRequest<{ runs: TestingRun[] }>("/testing/runs", { signal })
          .then(data => ({ ok: true as const, runs: data.runs }))
          .catch(caught => ({ ok: false as const, error: caught })),
        bugHuntClient.listRuns(null, signal, 50)
          .then(data => ({ ok: true as const, runs: data.runs }))
          .catch(caught => ({ ok: false as const, error: caught })),
      ]);
      if (signal.aborted) return;
      setDrafts(draftResult.drafts);
      setJobs(jobResult.jobs);
      if (runOutcome.ok) {
        setRuns(runOutcome.runs);
      } else {
        if (!signal.aborted && !onAuthFailure(runOutcome.error)) {
          setRuns([]);
          setRunsUnavailable(true);
        }
      }
      if (huntOutcome.ok) {
        setHuntRuns(huntOutcome.runs);
      } else if (!signal.aborted && !onAuthFailure(huntOutcome.error)) {
        setHuntRunsUnavailable(true);
      }
      setState("ready");
    } catch (caught) {
      if (signal.aborted || onAuthFailure(caught)) return;
      setError(errorText(caught));
      setState("error");
    }
  }, [signal, onAuthFailure]);

  useEffect(() => { void load(); }, [load]);

  const rows = useMemo(() => {
    const all = [
      ...drafts.map(draftToRow),
      ...jobs.map(jobToRow),
      ...runs.map(runToRow),
      ...huntRuns.map(bugHuntToRow),
    ];
    return all.sort((left, right) => Date.parse(right.updatedAt) - Date.parse(left.updatedAt));
  }, [drafts, jobs, runs, huntRuns]);

  const counts = useMemo(() => {
    const summary = {
      all: rows.length,
      generate: 0,
      automation: 0,
      bug_hunt: 0,
      active: 0,
      not_started: 0,
      done: 0,
      problem: 0,
      activeTimes: [] as string[],
      notStartedTimes: [] as string[],
      doneTimes: [] as string[],
      problemTimes: [] as string[],
    };
    for (const row of rows) {
      summary[row.flow] += 1;
      summary[row.bucket] += 1;
      if (row.bucket === "active") summary.activeTimes.push(row.updatedAt);
      else if (row.bucket === "not_started") summary.notStartedTimes.push(row.updatedAt);
      else if (row.bucket === "done") summary.doneTimes.push(row.updatedAt);
      else summary.problemTimes.push(row.updatedAt);
    }
    return summary;
  }, [rows]);

  const filtered = useMemo(() => {
    const needle = query.trim().toLowerCase();
    return rows.filter(row => {
      if (flowFilter !== "all" && row.flow !== flowFilter) return false;
      if (statusFilter !== "all" && row.bucket !== statusFilter) return false;
      if (!needle) return true;
      return [row.title, row.subtitle, row.statusLabel, row.flowLabel, ...row.tags]
        .join(" ")
        .toLowerCase()
        .includes(needle);
    });
  }, [rows, flowFilter, statusFilter, query]);

  const visible = useMemo(
    () => (pageSize === 0 ? filtered : filtered.slice(0, pageSize)),
    [filtered, pageSize],
  );

  return (
    <DashboardShell
      active="overview"
      userEmail={user.email}
      onLogout={onLogout}
      generateBadgeCount={state === "ready" ? drafts.length : undefined}
      automationBadgeCount={state === "ready" ? runs.length : undefined}
    >
      <section className="page-header" aria-labelledby="page-title">
        <div className="page-header-copy">
          <h1 id="page-title">Overview</h1>
        </div>
        <div className="page-header-actions">
          <Link className="button button-quiet" href="/testing">
            <IconBolt size={16} />
            <span>Testing</span>
          </Link>
          <Link className="button button-primary" href="/permintaan/baru">
            <IconPlus size={16} />
            <span>Test Case</span>
          </Link>
        </div>
      </section>

      <section className="grid grid-cols-4 max-[1180px]:grid-cols-2 max-md:grid-cols-1 gap-[16px] mb-[22px]" aria-label="Ringkasan status nyata">
        <KpiCard
          label="Sedang Berjalan"
          value={counts.active}
          sublabel={formatSharePercent(counts.active, counts.all)}
          detail="dari total aktivitas"
          variant="progress"
          timestamps={counts.activeTimes}
          loading={state === "loading"}
        />
        <KpiCard
          label="Draf & Belum Mulai"
          value={counts.not_started}
          sublabel={formatSharePercent(counts.not_started, counts.all)}
          detail={`${drafts.length} draf tersimpan`}
          variant="pending"
          timestamps={counts.notStartedTimes}
          loading={state === "loading"}
        />
        <KpiCard
          label="Selesai"
          value={counts.done}
          sublabel={formatSharePercent(counts.done, counts.all)}
          detail="hasil tersedia"
          variant="finished"
          timestamps={counts.doneTimes}
          loading={state === "loading"}
        />
        <KpiCard
          label="Bermasalah / Terblokir"
          value={counts.problem}
          sublabel={formatSharePercent(counts.problem, counts.all)}
          detail="perlu pemeriksaan"
          variant="blocked"
          timestamps={counts.problemTimes}
          loading={state === "loading"}
        />
      </section>

      {state === "error" && rows.length > 0 && (
        <div className="banner banner-error" role="alert">
          <strong>Daftar mungkin sudah berubah.</strong>
          <p>{error} Yang tampil adalah data terakhir yang berhasil dimuat.</p>
          <button type="button" className="button button-quiet button-sm" onClick={() => void load()}>
            Coba muat ulang
          </button>
        </div>
      )}

      {runsUnavailable && (
        <div className="banner banner-warn" role="status">
          <strong>Riwayat Automation Testing belum dapat dimuat di ringkasan.</strong>
          <p>Buka menu Automation Testing untuk melihat detail sesi.</p>
        </div>
      )}

      {huntRunsUnavailable && (
        <div className="banner banner-warn" role="status">
          <strong>Riwayat Bug Hunt belum dapat dimuat di ringkasan.</strong>
          <p>Buka menu Bug Hunt atau muat ulang daftar aktivitas.</p>
        </div>
      )}

      <section className="bg-surface border border-border rounded-lg shadow-xs overflow-hidden" aria-label="Daftar aktivitas QA">
        <div className="flex items-center justify-between gap-[12px] flex-wrap px-[12px] py-[12px] max-md:p-[8px] border-b border-border">
          <div className="relative flex-[1_1_260px] max-w-full min-w-0 max-md:max-w-none max-md:basis-full">
            <IconSearch size={16} className="absolute left-[12px] top-1/2 -translate-y-1/2 text-muted pointer-events-none" />
            <label className="visually-hidden" htmlFor="overview-search">Cari aktivitas QA</label>
            <input
              id="overview-search"
              className="input !pl-[36px]"
              type="search"
              value={query}
              onChange={event => setQuery(event.target.value)}
              placeholder="Cari URL target, nama dokumen, atau status…"
            />
          </div>

          <div className="flex items-center gap-[8px] flex-wrap max-md:w-full">
            <div className="inline-flex flex-wrap p-[3px] rounded-md bg-surface-subtle border border-border max-md:w-full max-md:justify-between" role="group" aria-label="Filter alur">
              {([
                ["all", `All (${counts.all})`],
                ["generate", `Generate (${counts.generate})`],
                ["automation", `Automation (${counts.automation})`],
                ["bug_hunt", `Bug Hunt (${counts.bug_hunt})`],
              ] as const).map(([key, label]) => (
                <button
                  key={key}
                  type="button"
                  className={`border-0 px-[11px] py-[6px] rounded-[7px] text-[0.78rem] font-semibold transition-[background-color,color] duration-150 max-md:flex-1 max-md:text-center max-md:min-h-[44px] ${flowFilter === key ? "bg-surface text-brand shadow-xs" : "bg-transparent text-muted hover:text-ink"}`}
                  aria-pressed={flowFilter === key}
                  onClick={() => setFlowFilter(key)}
                >
                  {label}
                </button>
              ))}
            </div>

            <div className="relative inline-flex items-center">
              <IconFilter size={15} className="absolute left-[10px] text-muted pointer-events-none" />
              <label className="visually-hidden" htmlFor="overview-status-filter">Filter status</label>
              <select
                id="overview-status-filter"
                className="input select !min-h-[36px] !py-[6px] !pl-[30px] !w-auto text-[0.8rem]"
                value={statusFilter}
                onChange={event => setStatusFilter(event.target.value as StatusFilter)}
              >
                {statusFilters.map(item => (
                  <option key={item.key} value={item.key}>
                    {item.label}{state === "ready" ? ` (${item.key === "all" ? counts.all : counts[item.key]})` : ""}
                  </option>
                ))}
              </select>
            </div>

            <div className="inline-flex items-center gap-[6px]">
              <label className="text-[0.8rem] text-muted" htmlFor="overview-page-size">Tampil</label>
              <select
                id="overview-page-size"
                className="input select !min-h-[36px] !py-[6px] !w-auto min-w-[72px] text-[0.8rem]"
                value={pageSize}
                onChange={event => setPageSize(Number(event.target.value))}
              >
                <option value={10}>10</option>
                <option value={25}>25</option>
                <option value={50}>50</option>
                <option value={0}>All</option>
              </select>
            </div>

            <button
              type="button"
              className="button button-quiet button-sm"
              onClick={() => void load()}
              disabled={state === "loading"}
            >
              <IconRefresh size={15} />
            </button>
          </div>
        </div>

        {state === "loading" && rows.length === 0 ? (
          <div className="empty-box" role="status">
            <strong>Memuat aktivitas QA…</strong>
            <span>Mengambil draf, permintaan Test Case, serta riwayat Automation Testing dan Bug Hunt.</span>
          </div>
        ) : state === "error" && rows.length === 0 ? (
          <div className="empty-box" role="alert">
            <strong>Data belum dapat dimuat</strong>
            <span>{error}</span>
            <button type="button" className="button button-primary" onClick={() => void load()}>
              Coba muat ulang
            </button>
          </div>
        ) : rows.length === 0 ? (
          <div className="empty-box">
            <strong>Belum ada aktivitas QA</strong>
            <span>Mulai dengan membuat Test Case, menjalankan Automation Testing, atau membuat Bug Hunt.</span>
            <div className="empty-actions">
              <Link className="button button-primary" href="/permintaan/baru">
                <IconPlus size={15} />
                <span>Generate Test Case</span>
              </Link>
              <Link className="button button-quiet" href="/testing">
                <IconBolt size={15} />
                <span>Automation Testing</span>
              </Link>
            </div>
          </div>
        ) : visible.length === 0 ? (
          <div className="empty-box">
            <strong>Tidak ada baris yang cocok</strong>
            <span>Ubah kata kunci pencarian atau pilih filter alur dan status lain.</span>
            <button
              type="button"
              className="button button-quiet"
              onClick={() => { setQuery(""); setFlowFilter("all"); setStatusFilter("all"); }}
            >
              Bersihkan filter
            </button>
          </div>
        ) : (
          <DashboardActivityTable rows={visible} caption="Daftar aktivitas QA milik akun aktif" showFlow />
        )}

        <div className="flex items-center justify-between gap-[12px] flex-wrap px-[20px] py-[13px] border-t border-border bg-surface-subtle">
          <p className="m-0 text-muted text-[0.78rem] tabular-nums" role="status" aria-atomic="true">
            {state === "ready"
              ? `Menampilkan ${visible.length} dari ${filtered.length} aktivitas${filtered.length !== rows.length ? ` (total ${rows.length})` : ""}.`
              : "Menyiapkan daftar…"}
          </p>
          {state === "ready" && filtered.length > visible.length && (
            <button type="button" className="link-button" onClick={() => setPageSize(0)}>
              Tampilkan semua ({filtered.length})
            </button>
          )}
        </div>
      </section>
    </DashboardShell>
  );
}
