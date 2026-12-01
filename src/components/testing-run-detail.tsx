"use client";

import Link from "next/link";
import { useCallback, useEffect, useRef, useState } from "react";
import type { TestRunCaseStatus, TestRunStatus } from "@/contracts/test-runs";
import type { StagingReadonlyPlan, StructuredFixturePlan, TestingRun } from "@/contracts/testing";
import { apiRequest, downloadDeliverable, errorText, HttpError } from "@/components/api-client";
import type { SessionContext } from "@/components/session-gate";
import { StatusChip, formatDateTime, shortId, type Tone } from "@/components/ui";

const runStatusLabel: Record<TestRunStatus, string> = {
  created: "Dalam antrean",
  running: "Sedang berjalan",
  completed: "Selesai",
  failed: "Gagal",
};

const runStatusTone: Record<TestRunStatus, Tone> = {
  created: "info",
  running: "active",
  completed: "done",
  failed: "problem",
};

const caseStatusLabel: Record<TestRunCaseStatus, string> = {
  pending: "Menunggu",
  passed: "Lulus",
  failed: "Gagal",
  blocked: "Terblokir",
  skipped: "Dilewati",
};

const caseStatusTone: Record<TestRunCaseStatus, Tone> = {
  pending: "neutral",
  passed: "done",
  failed: "problem",
  blocked: "info",
  skipped: "neutral",
};

function safeApiPath(candidate: string | null | undefined, fallback: string): string {
  if (candidate && candidate.startsWith("/api/v1/") && !candidate.startsWith("//")) return candidate;
  return fallback;
}

function formatDuration(durationMs: number | null | undefined): string {
  if (durationMs === null || durationMs === undefined) return "—";
  if (durationMs < 1000) return `${durationMs} ms`;
  return `${(durationMs / 1000).toFixed(2)} dtk`;
}

function summarizeActionPlan(
  plan: StructuredFixturePlan | null | undefined,
  stagingPlan?: StagingReadonlyPlan | null,
): string | null {
  if (stagingPlan) {
    const check = stagingPlan.assertion === "entry_load"
      ? "cek halaman awal"
      : stagingPlan.assertion === "page_title"
        ? `cek judul "${stagingPlan.expectedText}"`
        : `cek teks "${stagingPlan.expectedText}"`;
    return `rute /${stagingPlan.routeKey} → ${check}`;
  }
  if (!plan || !Array.isArray(plan.steps) || plan.steps.length === 0) return null;
  return plan.steps.map(step => {
    if (step.action === "navigate_fixture_page") return `buka /${step.pageId}`;
    if (step.action === "click_fixture_control") return `klik ${step.controlId}`;
    if (step.action === "assert_page_title") return `cek judul "${step.expectedText}"`;
    return `cek teks "${step.expectedText}"`;
  }).join(" → ");
}

function testedExportFileName(sourceFileName: string, runId: string): string {
  const base = sourceFileName.replace(/\.csv$/iu, "").replace(/[^A-Za-z0-9._-]+/gu, "_") || "testing";
  return `${base}_tested_${shortId(runId)}.csv`;
}

export default function TestingRunDetail({ runId, context }: { runId: string; context: SessionContext }) {
  const { signal, onAuthFailure } = context;

  const [run, setRun] = useState<TestingRun | null>(null);
  const [state, setState] = useState<"loading" | "ready" | "missing" | "error">("loading");
  const [error, setError] = useState("");
  const [stale, setStale] = useState(false);
  const [caseFilter, setCaseFilter] = useState<"all" | TestRunCaseStatus>("all");
  const [downloading, setDownloading] = useState<"export" | "source" | null>(null);
  const [downloadError, setDownloadError] = useState("");
  const seq = useRef(0);

  const load = useCallback(async (quiet = false) => {
    const current = ++seq.current;
    if (!quiet) setState("loading");
    try {
      const result = await apiRequest<{ run: TestingRun }>(`/testing/runs/${encodeURIComponent(runId)}`, { signal });
      if (current !== seq.current) return;
      setRun(result.run);
      setStale(false);
      setState("ready");
      setError("");
    } catch (caught) {
      if (current !== seq.current || signal.aborted || onAuthFailure(caught)) return;
      if (caught instanceof HttpError && caught.status === 404) {
        setState("missing");
        return;
      }
      setError(errorText(caught));
      if (!quiet) setState("error");
      else setStale(true);
    }
  }, [runId, signal, onAuthFailure]);

  useEffect(() => {
    void load();
    return () => { seq.current++; };
  }, [load]);

  useEffect(() => {
    if (!run) return;
    if (run.status !== "created" && run.status !== "running") return;
    const timer = window.setInterval(() => { void load(true); }, 4000);
    return () => window.clearInterval(timer);
  }, [run, load]);

  async function handleDownload(kind: "export" | "source") {
    if (!run || downloading) return;
    setDownloading(kind);
    setDownloadError("");
    try {
      const path = kind === "export"
        ? safeApiPath(run.exportCsvUrl, `/api/v1/testing/runs/${encodeURIComponent(run.runId)}/export.csv`)
        : safeApiPath(run.sourceCsvUrl, `/api/v1/testing/runs/${encodeURIComponent(run.runId)}/source.csv`);
      const fileName = kind === "export"
        ? testedExportFileName(run.fileName, run.runId)
        : run.fileName;
      await downloadDeliverable(path, fileName, signal);
    } catch (caught) {
      if (!signal.aborted && !onAuthFailure(caught)) setDownloadError(errorText(caught));
    } finally {
      setDownloading(null);
    }
  }

  if (state === "loading") return <main className="shell"><p className="empty" role="status">Memuat progres sesi Testing…</p></main>;

  if (state === "missing") return (
    <main className="shell">
      <section className="panel auth-panel" aria-labelledby="missing-run-title">
        <p className="eyebrow">SESI TESTING</p>
        <h1 id="missing-run-title">Sesi tidak ditemukan</h1>
        <p className="auth-description">Sesi ini tidak tersedia untuk akunmu, atau tautannya salah.</p>
        <div className="actions"><Link className="button button-primary" href="/testing">Kembali ke Testing</Link></div>
      </section>
    </main>
  );

  if (state === "error" || !run) return (
    <main className="shell">
      <section className="panel auth-panel" aria-labelledby="error-run-title">
        <p className="eyebrow">SESI TESTING</p>
        <h1 id="error-run-title">Sesi belum dapat dimuat</h1>
        <p className="auth-description">{error}</p>
        <div className="actions">
          <button type="button" className="button button-primary" onClick={() => void load()}>Coba lagi</button>
          <Link className="button button-quiet" href="/testing">Kembali ke Testing</Link>
        </div>
      </section>
    </main>
  );

  const cases = run.cases ?? [];
  const bugDrafts = run.bugDrafts ?? [];
  const visibleCases = caseFilter === "all" ? cases : cases.filter(item => item.status === caseFilter);
  const isFixtureRun = run.environment === "synthetic_fixture";
  const envLabel = run.environmentName || (isFixtureRun ? "Fixture sintetis" : "Staging HTTPS terdaftar");

  return (
    <main className="shell">
      <header className="topbar">
        <div className="brand">
          <span className="brand-mark" aria-hidden="true">QA</span>
          <span className="brand-text"><strong>Sesi Testing</strong><span className="mono">#{shortId(run.runId)}</span></span>
        </div>
        <nav className="topbar-nav" aria-label="Navigasi utama">
          <Link className="nav-link" href="/">Permintaan</Link>
          <Link className="nav-link" href="/testing" aria-current="page">Testing</Link>
        </nav>
        <div className="topbar-account">
          <Link className="link-button" href="/testing">Kembali ke Testing</Link>
        </div>
      </header>

      {stale && (
        <div className="banner banner-warn" role="status">
          Data mungkin sudah berubah. <button type="button" className="link-button" onClick={() => void load()}>Muat ulang</button>
        </div>
      )}

      <section className="panel detail-hero" aria-labelledby="run-title">
        <div>
          <p className="eyebrow">PROGRES &amp; HASIL TESTING</p>
          <h1 id="run-title" className="detail-url">{run.fileName}</h1>
          <p className="page-lede">
            {run.sourceKind === "uploaded_csv" ? "Sumber: CSV unggahan immutable (Draft)" : `Sumber: Versi Test Case v${run.versionNumber}`}
            {run.environmentBaseUrl && <> · Target terdaftar: <span className="mono">{run.environmentBaseUrl}</span></>}
            {" · "}SHA-256 <span className="mono">{run.fileSha256.slice(0, 12)}…</span>
            {" · "}Mulai {formatDateTime(run.startedAt ?? run.createdAt)}
            {run.finishedAt && <> · Selesai {formatDateTime(run.finishedAt)}</>}
          </p>
          {run.note && <p className="artifact-note">Catatan: {run.note}</p>}
        </div>
        <div className="status-stack">
          <div className="status-line">
            <span>Status sesi</span>
            <StatusChip tone={runStatusTone[run.status]}>{runStatusLabel[run.status]}</StatusChip>
          </div>
          <div className="status-line">
            <span>Lingkungan</span>
            <span className={`artifact-badge ${isFixtureRun ? "artifact-badge-draft" : "artifact-badge-version"}`}>
              {envLabel}
            </span>
          </div>
        </div>
      </section>

      {isFixtureRun ? (
        <div className="banner banner-warn fixture-banner" role="note">
          <strong>Hasil fixture sintetis — bukan hasil pengujian situs target asli.</strong>
          <p>
            Halaman ini dapat ditinggalkan dan dibuka kembali kapan saja. File CSV sumber tetap tersimpan utuh dan terpisah dari file hasil unduhan.
          </p>
        </div>
      ) : (
        <div className="banner banner-info fixture-banner" role="note">
          <strong>Hasil skenario tetap baca-saja pada environment terdaftar ({envLabel}).</strong>
          <p>
            Gangguan koneksi atau target yang belum siap diperiksa dicatat sebagai <strong>Terblokir</strong> (terpisah dari kegagalan assertion aplikasi). Periksa path halaman awal dan teks harapan lewat Cek koneksi pada environment terkait. File CSV sumber tetap utuh dan terpisah dari file hasil unduhan.
          </p>
        </div>
      )}

      <section className="panel" aria-labelledby="run-results-title">
        <div className="panel-head">
          <div>
            <h2 id="run-results-title">Hasil per test case</h2>
            <p className="panel-lede">
              {run.counts.total} total · {run.counts.passed} lulus · {run.counts.failed} gagal · {run.counts.blocked} terblokir · {run.counts.skipped} dilewati
            </p>
          </div>
          <div className="artifact-actions">
            <button
              type="button"
              className="button button-primary"
              disabled={downloading !== null || run.status !== "completed"}
              onClick={() => void handleDownload("export")}
            >
              {downloading === "export" ? "Mengunduh…" : "Unduh CSV hasil"}
            </button>
            <button
              type="button"
              className="button button-quiet"
              disabled={downloading !== null}
              onClick={() => void handleDownload("source")}
            >
              {downloading === "source" ? "Mengunduh…" : "Unduh CSV sumber"}
            </button>
            <button type="button" className="button button-quiet" onClick={() => void load()}>Muat ulang</button>
            {run.jobId && <Link className="button button-quiet" href={`/job/${run.jobId}`}>Lihat job asal</Link>}
          </div>
        </div>

        {downloadError && <p className="banner banner-error" role="alert">{downloadError}</p>}

        <div className="run-counts run-detail-filters" role="group" aria-label="Filter status case">
          {([
            ["all", `Semua (${run.counts.total})`],
            ["passed", `Lulus (${run.counts.passed})`],
            ["failed", `Gagal (${run.counts.failed})`],
            ["blocked", `Terblokir (${run.counts.blocked})`],
            ["skipped", `Dilewati (${run.counts.skipped})`],
          ] as const).map(([key, label]) => (
            <button
              key={key}
              type="button"
              className={`count-filter ${caseFilter === key ? "is-active" : ""}`}
              onClick={() => setCaseFilter(key)}
            >
              {label}
            </button>
          ))}
        </div>

        {visibleCases.length === 0 ? (
          <p className="empty-inline">Tidak ada case dengan status ini.</p>
        ) : (
          <ol className="run-cases-list">
            {visibleCases.map(item => (
              <li className="run-case-card" key={item.runCaseId} data-status={item.status}>
                <div className="run-case-head">
                  <div className="run-row-title">
                    <strong className="mono">{item.caseKey}</strong>
                    <span>{item.caseTitle}</span>
                    <StatusChip tone={caseStatusTone[item.status]}>{caseStatusLabel[item.status]}</StatusChip>
                  </div>
                  <div className="run-case-right">
                    <span className="run-case-time mono">{formatDuration(item.durationMs)}</span>
                    {item.bugDraftId && (
                      <Link className="button button-quiet bug-draft-link" href={`/testing/bug-drafts/${item.bugDraftId}`}>
                        Draf Bug Report
                      </Link>
                    )}
                  </div>
                </div>

                <p className="run-case-scenario">
                  Skenario:{" "}
                  {item.scenarioId
                    ? <><strong className="mono">{item.scenarioId}</strong> ({item.scenarioTitle})</>
                    : <span>Tanpa mapping skenario fixture pradefinisi</span>}
                  {item.finishedAt && <> · Selesai {formatDateTime(item.finishedAt)}</>}
                </p>

                <dl className="run-case-dl">
                  {summarizeActionPlan(item.actionPlan, item.stagingPlan) && (
                    <div>
                      <dt>Skenario tetap</dt>
                      <dd className="mono">{summarizeActionPlan(item.actionPlan, item.stagingPlan)}</dd>
                    </div>
                  )}
                  <div>
                    <dt>Expected</dt>
                    <dd className="preserve-lines">{item.expected || item.referenceExpected || "—"}</dd>
                  </div>
                  <div>
                    <dt>Actual</dt>
                    <dd className="preserve-lines">{item.actual || "—"}</dd>
                  </div>
                  {item.evidenceSummary && (
                    <div>
                      <dt>Bukti</dt>
                      <dd className="preserve-lines">{item.evidenceSummary}</dd>
                    </div>
                  )}
                  {(item.blockReason || item.translationReason) && (
                    <div>
                      <dt>{item.blockReason ? "Alasan terblokir" : "Catatan translasi"}</dt>
                      <dd className={`preserve-lines ${item.blockReason ? "run-case-block-reason" : ""}`}>
                        {item.blockReason || item.translationReason}
                      </dd>
                    </div>
                  )}
                </dl>
              </li>
            ))}
          </ol>
        )}
      </section>

      {bugDrafts.length > 0 && (
        <section className="panel test-runs-panel" aria-labelledby="session-bug-drafts-title">
          <div className="panel-head">
            <div>
              <h2 id="session-bug-drafts-title">Draf Bug Report terkait sesi ini ({bugDrafts.length})</h2>
              <p className="panel-lede">Hanya kegagalan assertion dengan bukti yang membuat atau menautkan draf Bug Report.</p>
            </div>
          </div>
          <ul className="bug-drafts-list">
            {bugDrafts.map(draft => (
              <li key={draft.bugDraftId} className="bug-draft-item">
                <div className="run-row-title">
                  <strong className="mono">{draft.caseKey}</strong>
                  <span className="artifact-badge artifact-badge-draft">Draft</span>
                  <span className="artifact-badge artifact-badge-archived">{draft.occurrenceCount}× sesi</span>
                </div>
                <p className="bug-draft-title">{draft.title}</p>
                <p className="run-row-meta">{draft.evidenceSummary}</p>
                <Link className="link-button" href={`/testing/bug-drafts/${draft.bugDraftId}`}>
                  Buka draf Bug Report
                </Link>
              </li>
            ))}
          </ul>
        </section>
      )}
    </main>
  );
}
