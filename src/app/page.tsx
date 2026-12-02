"use client";

import Link from "next/link";
import { useCallback, useEffect, useMemo, useState } from "react";
import type { Job, JobListResponse } from "@/contracts";
import { deliverableCatalog, type Draft } from "@/contracts/requests";
import type { TestingRun } from "@/contracts/testing";
import { apiRequest, errorText } from "@/components/api-client";
import { formatSharePercent } from "@/components/dashboard-metrics";
import DashboardShell from "@/components/dashboard-shell";
import {
  IconBolt,
  IconDocument,
  IconFilter,
  IconPlus,
  IconRefresh,
  IconSearch,
  IconSparkles,
  IconSpreadsheet,
} from "@/components/icons";
import SessionGate, { type SessionContext } from "@/components/session-gate";
import { isXlsxFileName } from "@/components/testing-xlsx-client";
import { KpiCard, StatusChip, formatDateTime, shortId, type Tone } from "@/components/ui";

type StatusFilter = "all" | "active" | "not_started" | "done" | "problem";
type FlowFilter = "all" | "generate" | "automation";

const statusFilters: { key: StatusFilter; label: string }[] = [
  { key: "all", label: "Semua status" },
  { key: "active", label: "Sedang berjalan" },
  { key: "not_started", label: "Draf / belum dimulai" },
  { key: "done", label: "Selesai" },
  { key: "problem", label: "Bermasalah / terblokir" },
];

type UnifiedRow = {
  key: string;
  href: string;
  flow: "generate" | "automation";
  flowLabel: string;
  title: string;
  subtitle: string;
  statusLabel: string;
  tone: Tone;
  bucket: Exclude<StatusFilter, "all">;
  actionLabel: string;
  updatedAt: string;
  tags: string[];
};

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

function jobToRow(job: Job): UnifiedRow {
  const base = {
    key: `job-${job.jobId}`,
    href: `/job/${job.jobId}`,
    flow: "generate" as const,
    flowLabel: "Generate Test Case",
    title: job.targetUrl,
    updatedAt: job.updatedAt,
    tags: [`#${shortId(job.jobId)}`],
  };
  if (job.deliveryStatus === "not_sent") {
    return {
      ...base,
      subtitle: "Siap dikirim ke agent QA",
      statusLabel: "Belum dikirim",
      tone: "neutral",
      bucket: "not_started",
      actionLabel: "Buka & kirim",
    };
  }
  if (job.deliveryStatus === "sending") {
    return {
      ...base,
      subtitle: "Pengiriman sedang diproses",
      statusLabel: "Mengirim",
      tone: "info",
      bucket: "active",
      actionLabel: "Lihat status",
    };
  }
  if (job.deliveryStatus === "failed") {
    return {
      ...base,
      subtitle: job.lastError?.message ?? "Pengiriman gagal; cek detail untuk kirim ulang",
      statusLabel: "Gagal kirim",
      tone: "problem",
      bucket: "problem",
      actionLabel: "Periksa",
    };
  }
  if (job.deliveryStatus === "unknown") {
    return {
      ...base,
      subtitle: "Status pengiriman belum pasti; periksa sebelum kirim ulang",
      statusLabel: "Belum pasti",
      tone: "problem",
      bucket: "problem",
      actionLabel: "Periksa",
    };
  }
  if (job.executionStatus === "succeeded") {
    return {
      ...base,
      subtitle: "Dokumen hasil tersedia untuk diunduh",
      statusLabel: "Selesai",
      tone: "done",
      bucket: "done",
      actionLabel: "Lihat hasil",
    };
  }
  if (job.executionStatus === "failed") {
    return {
      ...base,
      subtitle: job.lastError?.message ?? "Eksekusi tidak selesai",
      statusLabel: "Gagal",
      tone: "problem",
      bucket: "problem",
      actionLabel: "Lihat hasil",
    };
  }
  if (job.executionStatus === "running") {
    return {
      ...base,
      subtitle: "Agent QA sedang memproses permintaan",
      statusLabel: "Berjalan",
      tone: "active",
      bucket: "active",
      actionLabel: "Pantau",
    };
  }
  return {
    ...base,
    subtitle: "Diterima agent QA; menunggu eksekusi",
    statusLabel: "Diterima QA",
    tone: "info",
    bucket: "active",
    actionLabel: "Lihat status",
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
  const [runsUnavailable, setRunsUnavailable] = useState(false);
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
    try {
      const [draftResult, jobResult, runOutcome] = await Promise.all([
        apiRequest<{ drafts: Draft[] }>("/drafts", { signal }),
        apiRequest<JobListResponse>("/jobs", { signal }),
        apiRequest<{ runs: TestingRun[] }>("/testing/runs", { signal })
          .then(data => ({ ok: true as const, runs: data.runs }))
          .catch(caught => ({ ok: false as const, error: caught })),
      ]);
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
    ];
    return all.sort((left, right) => Date.parse(right.updatedAt) - Date.parse(left.updatedAt));
  }, [drafts, jobs, runs]);

  const counts = useMemo(() => {
    const summary = {
      all: rows.length,
      generate: 0,
      automation: 0,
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
      if (row.flow === "generate") summary.generate += 1;
      else summary.automation += 1;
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
          <h1 id="page-title">Ringkasan QA</h1>
          <p className="page-subtitle">
            {state === "ready"
              ? `${counts.generate} alur Generate Test Case · ${counts.automation} sesi Automation Testing milik akun aktif`
              : "Pantau pembuatan dokumen test case dan eksekusi automation testing milik akunmu."}
          </p>
        </div>
        <div className="page-header-actions">
          <Link className="button button-quiet" href="/testing">
            <IconBolt size={16} />
            <span>Automation Testing</span>
          </Link>
          <Link className="button button-primary" href="/permintaan/baru">
            <IconPlus size={16} />
            <span>Generate Test Case</span>
          </Link>
        </div>
      </section>

      <section className="kpi-grid" aria-label="Ringkasan status nyata">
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

      <section className="flow-cards-grid" aria-label="Dua alur utama dashboard">
        <article className="flow-card">
          <div className="flow-card-head">
            <span className="flow-icon flow-icon-blue" aria-hidden="true">
              <IconSpreadsheet size={18} />
            </span>
            <div>
              <span className="flow-kicker">Alur Utama 1</span>
              <h2>Generate Test Case</h2>
            </div>
          </div>
          <p className="flow-desc">
            Masukkan URL target, pindai halaman publik atau tambah URL manual, tentukan fokus &amp; larangan pengujian, serta siapkan dokumen requirement opsional (PDF/DOCX tanpa AI eksternal).
          </p>
          <div className="flow-meta-row">
            <span className="capability-pill capability-ready">Aktif di workspace: Scan URL, fokus/larangan, generator XLSX rule-based (PDF/DOCX lokal), CSV</span>
            <span className="capability-pill capability-pending">Batas: Bukan AI, PDF scan tanpa teks ditolak, butuh migrasi 013 &amp; 014 (belum diterapkan)</span>
          </div>
          <div className="flow-card-foot">
            <Link className="button button-primary" href="/permintaan/baru">
              <IconSparkles size={15} />
              <span>Mulai Generate Test Case</span>
            </Link>
          </div>
        </article>

        <article className="flow-card">
          <div className="flow-card-head">
            <span className="flow-icon flow-icon-teal" aria-hidden="true">
              <IconBolt size={18} />
            </span>
            <div>
              <span className="flow-kicker">Alur Utama 2</span>
              <h2>Automation Testing</h2>
            </div>
          </div>
          <p className="flow-desc">
            Pilih versi test case dari dashboard atau unggah dokumen test case, verifikasi environment uji, jalankan pengujian, lalu unduh dokumen hasil yang diperbarui tanpa menimpa dokumen sumber.
          </p>
          <div className="flow-meta-row">
            <span className="capability-pill capability-ready">Aktif di workspace: Preview, run &amp; ekspor XLSX (dashboard &amp; unggahan privat), serta CSV</span>
            <span className="capability-pill capability-pending">Batas: Klik staging tetap Terblokir; unggahan XLSX butuh migrasi 015 (belum diterapkan)</span>
          </div>
          <div className="flow-card-foot">
            <Link className="button button-quiet" href="/testing">
              <IconBolt size={15} />
              <span>Buka Automation Testing</span>
            </Link>
          </div>
        </article>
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
          <p>Data Generate Test Case tetap ditampilkan. Buka menu Automation Testing untuk melihat detail sesi.</p>
        </div>
      )}

      <section className="table-card" aria-label="Daftar aktivitas Generate Test Case dan Automation Testing">
        <div className="table-toolbar">
          <div className="search-input-wrap">
            <IconSearch size={16} className="search-input-icon" />
            <label className="visually-hidden" htmlFor="overview-search">Cari aktivitas QA</label>
            <input
              id="overview-search"
              className="input search-input"
              type="search"
              value={query}
              onChange={event => setQuery(event.target.value)}
              placeholder="Cari URL target, nama dokumen, atau status…"
            />
          </div>

          <div className="toolbar-controls">
            <div className="segmented-control" role="group" aria-label="Filter alur">
              {([
                ["all", `Semua (${counts.all})`],
                ["generate", `Generate (${counts.generate})`],
                ["automation", `Automation (${counts.automation})`],
              ] as const).map(([key, label]) => (
                <button
                  key={key}
                  type="button"
                  className={`segment-btn ${flowFilter === key ? "is-active" : ""}`}
                  aria-pressed={flowFilter === key}
                  onClick={() => setFlowFilter(key)}
                >
                  {label}
                </button>
              ))}
            </div>

            <div className="select-icon-wrap">
              <IconFilter size={15} className="select-prefix-icon" />
              <label className="visually-hidden" htmlFor="overview-status-filter">Filter status</label>
              <select
                id="overview-status-filter"
                className="input select compact-select"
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

            <div className="page-size-wrap">
              <label className="page-size-label" htmlFor="overview-page-size">Tampil</label>
              <select
                id="overview-page-size"
                className="input select compact-select page-size-select"
                value={pageSize}
                onChange={event => setPageSize(Number(event.target.value))}
              >
                <option value={10}>10</option>
                <option value={25}>25</option>
                <option value={50}>50</option>
                <option value={0}>Semua</option>
              </select>
            </div>

            <button
              type="button"
              className="button button-quiet button-sm"
              onClick={() => void load()}
              disabled={state === "loading"}
            >
              <IconRefresh size={15} />
              <span>{state === "loading" ? "Memuat…" : "Muat ulang"}</span>
            </button>
          </div>
        </div>

        {state === "loading" && rows.length === 0 ? (
          <div className="empty-box" role="status">
            <strong>Memuat aktivitas QA…</strong>
            <span>Mengambil draf, permintaan generate test case, dan riwayat sesi automation.</span>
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
            <span>Mulai dengan membuat permintaan Generate Test Case atau jalankan sesi Automation Testing pertama.</span>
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
          <div className="table-scroll">
            <table className="data-table">
              <caption className="visually-hidden">Daftar Generate Test Case dan Automation Testing milik akun aktif</caption>
              <thead>
                <tr>
                  <th scope="col">Target / Dokumen</th>
                  <th scope="col">Alur</th>
                  <th scope="col">Ringkasan</th>
                  <th scope="col">Diperbarui</th>
                  <th scope="col">Status</th>
                  <th scope="col"><span className="visually-hidden">Tindakan</span></th>
                </tr>
              </thead>
              <tbody>
                {visible.map(row => (
                  <tr key={row.key}>
                    <td data-label="Target / Dokumen">
                      <div className="row-entity">
                        <span
                          className={`row-entity-icon ${row.flow === "generate" ? "is-generate" : "is-automation"}`}
                          aria-hidden="true"
                        >
                          {row.flow === "generate" ? <IconDocument size={16} /> : <IconBolt size={16} />}
                        </span>
                        <div className="row-entity-copy">
                          <span className="row-title mono">{row.title}</span>
                          <span className="row-subtitle">{row.subtitle}</span>
                        </div>
                      </div>
                    </td>
                    <td data-label="Alur" className="cell-flow">
                      <span>{row.flowLabel}</span>
                    </td>
                    <td data-label="Ringkasan">
                      <div className="tag-list">
                        {row.tags.map(tag => <span className="tag" key={tag}>{tag}</span>)}
                      </div>
                    </td>
                    <td data-label="Diperbarui" className="cell-date">
                      {formatDateTime(row.updatedAt)}
                    </td>
                    <td data-label="Status">
                      <StatusChip tone={row.tone}>{row.statusLabel}</StatusChip>
                    </td>
                    <td data-label="Tindakan" className="cell-action">
                      <Link className="button button-quiet button-sm" href={row.href}>
                        {row.actionLabel}
                      </Link>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}

        <div className="table-footer">
          <p className="table-footer-count" role="status" aria-atomic="true">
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
