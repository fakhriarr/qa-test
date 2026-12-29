"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
import type { Job, JobListResponse } from "@/contracts";
import { deliverableCatalog, type Draft } from "@/contracts/requests";
import type { TestingRun } from "@/contracts/testing";
import { TextField } from "@/components/affect/text-field";
import { SegmentedControl } from "@/components/affect/segmented-control";
import { Select } from "@/components/affect/select";
import { Button } from "@/components/affect/button";
import { ButtonLink } from "@/components/affect/button-link";
import { Card } from "@/components/affect/card";
import { EmptyState } from "@/components/affect/empty-state";
import { apiRequest, errorText } from "@/components/api-client";
import ActivitySkeleton from "@/components/activity-skeleton";
import { bugHuntClient, type ListedHuntRun } from "@/components/bug-hunt-client";
import { bugHuntToRow, jobToRow, type UnifiedRow } from "@/components/dashboard-activity";
import DashboardActivityTable from "@/components/dashboard-activity-table";
import { formatSharePercent } from "@/components/dashboard-metrics";
import DashboardShell from "@/components/dashboard-shell";
import {
  IconAlert,
  IconBolt,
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
      <div className="overview-intro">
        <section className="page-header" aria-labelledby="page-title">
          <div className="page-header-copy">
            <h1 id="page-title">Overview</h1>
          </div>
          <div className="page-header-actions">
            <ButtonLink variant="secondary" size="lg" href="/testing" icon={<IconBolt size={16} />}>Testing</ButtonLink>
            <ButtonLink size="lg" href="/permintaan/baru" icon={<IconPlus size={16} />}>Test Case</ButtonLink>
          </div>
        </section>

        <section className="metrics-grid" aria-label="Ringkasan status nyata">
          <div className="blue-texture" aria-hidden="true" />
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
      </div>

      {state === "error" && rows.length > 0 && (
        <div className="banner banner-error" role="alert">
          <strong>Daftar mungkin sudah berubah.</strong>
          <p>{error} Yang tampil adalah data terakhir yang berhasil dimuat.</p>
          <Button variant="secondary" onClick={() => void load()}>Coba muat ulang</Button>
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

      <Card as="section" style={{ gap: 0, padding: 0, overflow: "hidden" }} aria-label="Daftar aktivitas QA">
        <div className="flex items-center justify-between gap-[12px] flex-wrap px-[12px] py-[12px] max-md:p-[8px] border-b border-border">
          <TextField
            id="overview-search"
            className="flex-[1_1_260px] min-w-0 max-md:basis-full"
            type="search"
            aria-label="Cari aktivitas QA"
            prefix={<IconSearch size={16} />}
            clearable
            value={query}
            onChange={event => setQuery(event.target.value)}
            placeholder="Cari URL target, nama dokumen, atau status…"
          />

          <div className="flex items-center gap-[8px] flex-wrap max-md:w-full">
            <SegmentedControl
              className="max-md:w-full"
              variant="tray"
              aria-label="Filter alur"
              value={flowFilter}
              onChange={setFlowFilter}
              options={[
                { value: "all", label: "All", count: counts.all },
                { value: "generate", label: "Generate", count: counts.generate },
                { value: "automation", label: "Automation", count: counts.automation },
                { value: "bug_hunt", label: "Bug Hunt", count: counts.bug_hunt },
              ]}
            />

            <div className="inline-flex items-center gap-[6px]">
              <label className="text-[12px] text-muted" htmlFor="overview-status-filter">Status</label>
              <Select
                id="overview-status-filter"
                className="w-auto min-w-[150px]"
                value={statusFilter}
                onChange={value => setStatusFilter(value as StatusFilter)}
                options={statusFilters.map(item => ({ value: item.key, label: `${item.label}${state === "ready" ? ` (${item.key === "all" ? counts.all : counts[item.key]})` : ""}` }))}
              />
            </div>

            <div className="inline-flex items-center gap-[6px]">
              <label className="text-[12px] text-muted" htmlFor="overview-page-size">Tampil</label>
              <Select
                id="overview-page-size"
                className="w-auto min-w-[72px]"
                value={String(pageSize)}
                onChange={value => setPageSize(Number(value))}
                options={[{ value: "10", label: "10" }, { value: "25", label: "25" }, { value: "50", label: "50" }, { value: "0", label: "All" }]}
              />
            </div>

            <Button
              variant="secondary"
              size="lg"
              aria-label="Muat ulang daftar"
              icon={<IconRefresh size={16} />}
              loading={state === "loading"}
              onClick={() => void load()}
            />
          </div>
        </div>

        {state === "loading" && rows.length === 0 ? (
          <ActivitySkeleton label="Memuat aktivitas QA" />
        ) : state === "error" && rows.length === 0 ? (
          <EmptyState
            bare
            style={{ padding: "48px 24px" }}
            role="alert"
            icon={<IconAlert size={18} />}
            title="Data belum dapat dimuat"
            text={error}
            action={<Button size="lg" onClick={() => void load()}>Coba muat ulang</Button>}
          />
        ) : rows.length === 0 ? (
          <EmptyState
            bare
            style={{ padding: "48px 24px" }}
            title="Belum ada aktivitas QA"
            text="Mulai dengan membuat Test Case, menjalankan Automation Testing, atau membuat Bug Hunt."
            action={
              <>
                <ButtonLink size="lg" href="/permintaan/baru" icon={<IconPlus size={16} />}>Generate Test Case</ButtonLink>
                <ButtonLink variant="secondary" size="lg" href="/testing" icon={<IconBolt size={16} />}>Automation Testing</ButtonLink>
              </>
            }
          />
        ) : visible.length === 0 ? (
          <EmptyState
            bare
            style={{ padding: "48px 24px" }}
            icon={<IconSearch size={18} />}
            title="Tidak ada baris yang cocok"
            text="Ubah kata kunci pencarian atau pilih filter alur dan status lain."
            action={
              <Button variant="secondary" size="lg" onClick={() => { setQuery(""); setFlowFilter("all"); setStatusFilter("all"); }}>
                Bersihkan filter
              </Button>
            }
          />
        ) : (
          <DashboardActivityTable rows={visible} caption="Daftar aktivitas QA milik akun aktif" showFlow />
        )}

        <div className="flex items-center justify-between gap-[12px] flex-wrap px-[20px] py-[13px] border-t border-border bg-surface-subtle">
          <p className="m-0 text-muted text-[12px] tabular-nums" role="status" aria-atomic="true">
            {state === "ready"
              ? `Menampilkan ${visible.length} dari ${filtered.length} aktivitas${filtered.length !== rows.length ? ` (total ${rows.length})` : ""}.`
              : "Menyiapkan daftar…"}
          </p>
          {state === "ready" && filtered.length > visible.length && (
            <Button type="button" variant="ghost" size="sm" onClick={() => setPageSize(0)}>
              Tampilkan semua ({filtered.length})
            </Button>
          )}
        </div>
      </Card>
    </DashboardShell>
  );
}
