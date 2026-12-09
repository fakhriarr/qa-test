"use client";

import Link from "next/link";
import { useCallback, useEffect, useRef, useState } from "react";
import type { TestRunCaseStatus, TestRunStatus } from "@/contracts/test-runs";
import type { StagingReadonlyPlan, StructuredFixturePlan, TestingRun } from "@/contracts/testing";
import { apiRequest, downloadDeliverable, errorText, HttpError } from "@/components/api-client";
import DashboardShell from "@/components/dashboard-shell";
import { IconDownload, IconRefresh, IconSpreadsheet } from "@/components/icons";
import type { SessionContext } from "@/components/session-gate";
import {
  automationPlaywrightBundleDownloadPath,
  automationUpdatedWorkbookDownloadPath,
  buildExportRunXlsxRequest,
  buildPromoteAutomationWorkbookRequest,
  buildRetryAutomationRunRequest,
  downloadAutomationArtifactFile,
  explainAutomationError,
  explainXlsxError,
  exportRunXlsxDownloadPath,
  exportedXlsxFileName,
  isXlsxRunEligibleForExport,
  safeEvidenceUrl,
  uploadedXlsxSourceDownloadPath,
  type ExportTestingRunXlsxResponse,
  type ExportedXlsxVersion,
  type PromoteAutomationWorkbookResponse,
  type RetryAutomationRunResponse,
} from "@/components/testing-xlsx-client";
import { StatusChip, formatBytes, formatDateTime, shortId, type Tone } from "@/components/ui";

type EffectiveRunStatus = TestRunStatus | "queued";

const runStatusLabel: Record<EffectiveRunStatus, string> = {
  created: "Dalam antrean",
  queued: "Dalam antrean",
  running: "Sedang berjalan",
  completed: "Selesai",
  failed: "Gagal",
};

const runStatusTone: Record<EffectiveRunStatus, Tone> = {
  created: "info",
  queued: "info",
  running: "active",
  completed: "done",
  failed: "problem",
};

const deliveryStatusLabel: Record<NonNullable<TestingRun["deliveryStatus"]>, string> = {
  not_applicable: "Lokal",
  pending: "Menunggu kirim",
  sending: "Mengirim",
  accepted: "Diterima agent",
  rejected: "Ditolak",
  unknown: "Tidak pasti",
};

const deliveryStatusTone: Record<NonNullable<TestingRun["deliveryStatus"]>, Tone> = {
  not_applicable: "neutral",
  pending: "neutral",
  sending: "active",
  accepted: "done",
  rejected: "problem",
  unknown: "info",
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
  const { user, signal, onAuthFailure, onLogout } = context;

  const [run, setRun] = useState<TestingRun | null>(null);
  const [state, setState] = useState<"loading" | "ready" | "missing" | "error">("loading");
  const [error, setError] = useState("");
  const [stale, setStale] = useState(false);
  const [caseFilter, setCaseFilter] = useState<"all" | TestRunCaseStatus>("all");
  const [downloading, setDownloading] = useState<"export" | "source" | "xlsx_run" | "xlsx_version" | "automation_workbook" | "automation_bundle" | null>(null);
  const [downloadError, setDownloadError] = useState("");

  const [exportingXlsx, setExportingXlsx] = useState(false);
  const [exportedXlsx, setExportedXlsx] = useState<{ version: ExportedXlsxVersion; replay: boolean } | null>(null);
  const [exportXlsxError, setExportXlsxError] = useState("");
  const [retryingDispatch, setRetryingDispatch] = useState(false);
  const [retryDispatchMessage, setRetryDispatchMessage] = useState("");
  const [retryDispatchError, setRetryDispatchError] = useState("");
  const [artifactNotice, setArtifactNotice] = useState("");
  const [artifactError, setArtifactError] = useState("");
  const [promotingWorkbook, setPromotingWorkbook] = useState(false);
  const [promotedWorkbook, setPromotedWorkbook] = useState<PromoteAutomationWorkbookResponse | null>(null);
  const [promoteError, setPromoteError] = useState("");
  const exportingXlsxRef = useRef(false);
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
    const effective = run.automationStatus ?? run.status;
    if (effective !== "created" && effective !== "queued" && effective !== "running") return;
    const timer = window.setInterval(() => { void load(true); }, 4000);
    return () => window.clearInterval(timer);
  }, [run, load]);

  async function handleRetryDispatch() {
    if (!run || retryingDispatch) return;
    setRetryingDispatch(true);
    setRetryDispatchError("");
    setRetryDispatchMessage("");
    try {
      const req = buildRetryAutomationRunRequest(run.runId);
      const result = await apiRequest<RetryAutomationRunResponse>(req.path, {
        method: req.method,
        signal,
      });
      setRun(result.run);
      const nextDelivery = result.deliveryStatus ?? result.run.deliveryStatus;
      setRetryDispatchMessage(
        nextDelivery === "accepted"
          ? "Pengiriman ulang berhasil diterima oleh agent OpenBot."
          : `Pengiriman ulang diproses (status pengiriman: ${nextDelivery ? deliveryStatusLabel[nextDelivery] : "tercatat"}).`,
      );
    } catch (caught) {
      if (signal.aborted || onAuthFailure(caught)) return;
      setRetryDispatchError(explainAutomationError(caught, errorText(caught)));
    } finally {
      setRetryingDispatch(false);
    }
  }

  async function handleDownloadAutomationArtifact(kind: "automation_workbook" | "automation_bundle") {
    if (!run || downloading) return;
    setDownloading(kind);
    setArtifactError("");
    setArtifactNotice("");
    try {
      const path = kind === "automation_workbook"
        ? automationUpdatedWorkbookDownloadPath(run.runId)
        : automationPlaywrightBundleDownloadPath(run.runId);
      const fallbackFileName = kind === "automation_workbook"
        ? exportedXlsxFileName(run.fileName, run.runId)
        : `playwright_bundle_${shortId(run.runId)}.zip`;
      const savedName = await downloadAutomationArtifactFile(path, fallbackFileName, signal);
      setArtifactNotice(`Artefak "${savedName}" berhasil diunduh.`);
    } catch (caught) {
      if (!signal.aborted && !onAuthFailure(caught)) {
        if (caught instanceof HttpError && (caught.status === 404 || caught.code === "ARTIFACT_NOT_FOUND")) {
          setArtifactError(
            kind === "automation_workbook"
              ? "Workbook hasil (.xlsx) belum siap atau belum diunggah oleh agent OpenBot."
              : "Bundel skrip Playwright (.zip / .spec.ts) belum siap atau belum diunggah oleh agent OpenBot.",
          );
        } else {
          setArtifactError(explainAutomationError(caught, errorText(caught)));
        }
      }
    } finally {
      setDownloading(null);
    }
  }

  async function handlePromoteWorkbook() {
    if (!run || promotingWorkbook) return;
    setPromotingWorkbook(true);
    setPromoteError("");
    try {
      const req = buildPromoteAutomationWorkbookRequest(run.runId);
      const result = await apiRequest<PromoteAutomationWorkbookResponse>(req.path, {
        method: req.method,
        signal,
      });
      setPromotedWorkbook(result);
    } catch (caught) {
      if (signal.aborted || onAuthFailure(caught)) return;
      if (caught instanceof HttpError && (caught.status === 404 || caught.code === "ARTIFACT_NOT_FOUND")) {
        setPromoteError("Workbook hasil belum tersedia atau belum diunggah oleh agent OpenBot sehingga belum dapat disimpan ke versi deliverable.");
      } else {
        setPromoteError(explainAutomationError(caught, errorText(caught)));
      }
    } finally {
      setPromotingWorkbook(false);
    }
  }

  async function handleDownload(kind: "export" | "source") {
    if (!run || downloading) return;
    setDownloading(kind);
    setDownloadError("");
    try {
      const isXlsxSource = isXlsxRunEligibleForExport(run);
      const path = kind === "export"
        ? safeApiPath(run.exportCsvUrl, `/api/v1/testing/runs/${encodeURIComponent(run.runId)}/export.csv`)
        : run.sourceKind === "uploaded_xlsx"
          ? uploadedXlsxSourceDownloadPath(run.runId)
          : isXlsxSource && run.jobId && run.deliverableId && run.versionId
            ? `/api/v1/jobs/${encodeURIComponent(run.jobId)}/deliverables/${encodeURIComponent(run.deliverableId)}/versions/${encodeURIComponent(run.versionId)}`
            : safeApiPath(run.sourceCsvUrl, `/api/v1/testing/runs/${encodeURIComponent(run.runId)}/source.csv`);
      const fileName = kind === "export"
        ? testedExportFileName(run.fileName, run.runId)
        : run.fileName;
      await downloadDeliverable(path, fileName, signal);
    } catch (caught) {
      if (!signal.aborted && !onAuthFailure(caught)) setDownloadError(explainXlsxError(caught, errorText(caught)));
    } finally {
      setDownloading(null);
    }
  }

  async function handleExportXlsx() {
    if (!run || exportingXlsxRef.current || exportingXlsx) return;
    exportingXlsxRef.current = true;
    setExportingXlsx(true);
    setExportXlsxError("");
    try {
      const req = buildExportRunXlsxRequest(run.runId);
      const result = await apiRequest<ExportTestingRunXlsxResponse>(req.path, {
        method: req.method,
        signal,
      });
      setExportedXlsx(result);
    } catch (caught) {
      if (signal.aborted || onAuthFailure(caught)) return;
      setExportXlsxError(explainXlsxError(caught, errorText(caught)));
    } finally {
      exportingXlsxRef.current = false;
      setExportingXlsx(false);
    }
  }

  async function handleDownloadXlsx(target: "xlsx_run" | "xlsx_version") {
    if (!run || downloading) return;
    setDownloading(target);
    setDownloadError("");
    setExportXlsxError("");
    try {
      const path = target === "xlsx_version" && exportedXlsx
        ? exportRunXlsxDownloadPath(run.runId, exportedXlsx.version.downloadUrl)
        : exportRunXlsxDownloadPath(run.runId, exportedXlsx?.version.runDownloadUrl);
      const fileName = exportedXlsx?.version.fileName ?? exportedXlsxFileName(run.fileName, run.runId);
      await downloadDeliverable(path, fileName, signal);
    } catch (caught) {
      if (!signal.aborted && !onAuthFailure(caught)) {
        const message = explainXlsxError(caught, errorText(caught));
        if (target === "xlsx_run") setExportXlsxError(message);
        else setDownloadError(message);
      }
    } finally {
      setDownloading(null);
    }
  }

  if (state === "loading") {
    return (
      <DashboardShell active="automation" userEmail={user.email} onLogout={onLogout}>
        <div className="empty-box" role="status"><strong>Memuat progres sesi Automation Testing…</strong></div>
      </DashboardShell>
    );
  }

  if (state === "missing") {
    return (
      <DashboardShell active="automation" userEmail={user.email} onLogout={onLogout}>
        <section className="panel max-w-[560px] mx-auto my-[40px] p-[28px]" aria-labelledby="missing-run-title">
          <p className="eyebrow">AUTOMATION TESTING</p>
          <h1 id="missing-run-title">Sesi tidak ditemukan</h1>
          <p className="mt-[10px] mb-[20px] text-muted text-[0.88rem] leading-[1.55]">Sesi ini tidak tersedia untuk akunmu, atau tautannya salah.</p>
          <div className="actions"><Link className="button button-primary" href="/testing">Kembali ke Automation Testing</Link></div>
        </section>
      </DashboardShell>
    );
  }

  if (state === "error" || !run) {
    return (
      <DashboardShell active="automation" userEmail={user.email} onLogout={onLogout}>
        <section className="panel max-w-[560px] mx-auto my-[40px] p-[28px]" aria-labelledby="error-run-title">
          <p className="eyebrow">AUTOMATION TESTING</p>
          <h1 id="error-run-title">Sesi belum dapat dimuat</h1>
          <p className="mt-[10px] mb-[20px] text-muted text-[0.88rem] leading-[1.55]">{error}</p>
          <div className="actions">
            <button type="button" className="button button-primary" onClick={() => void load()}>Coba lagi</button>
            <Link className="button button-quiet" href="/testing">Kembali ke Automation Testing</Link>
          </div>
        </section>
      </DashboardShell>
    );
  }

  const cases = run.cases ?? [];
  const bugDrafts = run.bugDrafts ?? [];
  const visibleCases = caseFilter === "all" ? cases : cases.filter(item => item.status === caseFilter);
  const isFixtureRun = run.environment === "synthetic_fixture";
  const isAutomationRun = run.mode === "openbot_playwright";
  const effectiveStatus: EffectiveRunStatus = run.automationStatus ?? run.status;
  const isPollingActive = effectiveStatus === "created" || effectiveStatus === "queued" || effectiveStatus === "running";
  const canRetryDispatch = isAutomationRun && (
    run.deliveryStatus === "rejected" ||
    run.deliveryStatus === "unknown" ||
    (run.deliveryStatus === "pending" && Boolean(run.lastError))
  );
  const envLabel = run.environmentName || (
    isFixtureRun
      ? "Fixture sintetis"
      : run.environment === "production"
        ? "Production (Baca-saja)"
        : isAutomationRun
          ? "Staging (Playwright OpenBot)"
          : "Staging HTTPS terdaftar"
  );
  const isXlsxRun = isXlsxRunEligibleForExport(run);
  const executedPassedOrFailedCount = cases.filter(
    item => (item.status === "passed" || item.status === "failed") && item.actual.trim().length > 0 && item.evidenceSummary.trim().length > 0,
  ).length;
  const canTriggerXlsxExport = !isAutomationRun && isXlsxRun && run.status === "completed" && executedPassedOrFailedCount > 0 && !exportingXlsx;

  return (
    <DashboardShell active="automation" userEmail={user.email} onLogout={onLogout}>
      <section className="page-header" aria-labelledby="run-title">
        <div className="page-header-copy">
          <p className="eyebrow">SESI AUTOMATION · #{shortId(run.runId)}</p>
          <h1 id="run-title" className="font-mono text-[clamp(1.15rem,2vw,1.48rem)] break-words">{run.fileName}</h1>
          <p className="page-subtitle">
            {run.sourceKind === "uploaded_xlsx"
              ? "Sumber: unggahan workbook privat (.xlsx)"
              : run.sourceKind === "uploaded_csv"
                ? "Sumber: unggahan CSV privat (Draft)"
                : `Sumber: Versi Test Case v${run.versionNumber}${isXlsxRun ? " (Workbook XLSX)" : " (CSV)"}`}
            {run.environmentBaseUrl && <> · Target: <span className="mono">{run.environmentBaseUrl}</span></>}
            {" · "}SHA-256 <span className="mono">{run.fileSha256.slice(0, 12)}…</span>
            {" · "}Mulai {formatDateTime(run.startedAt ?? run.createdAt)}
            {run.finishedAt && <> · Selesai {formatDateTime(run.finishedAt)}</>}
          </p>
          {run.note && <p className="mt-[6px] mb-0 text-ink-secondary text-[0.8rem]">Catatan: {run.note}</p>}
        </div>
        <div className="page-header-actions">
          <Link className="button button-quiet" href="/testing">Kembali ke Automation Testing</Link>
        </div>
      </section>

      {stale && (
        <div className="banner banner-warn" role="status">
          Data mungkin sudah berubah. <button type="button" className="link-button" onClick={() => void load()}>Muat ulang</button>
        </div>
      )}

      <section className="panel flex items-center justify-between gap-[18px] flex-wrap px-[20px] py-[16px] mb-[18px]" aria-label="Status sesi testing">
        <div className="flex items-center gap-[10px] flex-wrap">
          <span className="text-[0.78rem] font-semibold text-muted">Status sesi</span>
          <StatusChip tone={runStatusTone[effectiveStatus]}>{runStatusLabel[effectiveStatus]}</StatusChip>
          {isPollingActive && (
            <span className="text-[0.74rem] text-muted" role="status">Memantau otomatis…</span>
          )}
        </div>
        {isAutomationRun && run.deliveryStatus && run.deliveryStatus !== "not_applicable" && (
          <div className="flex items-center gap-[10px] flex-wrap">
            <span className="text-[0.78rem] font-semibold text-muted">Pengiriman agent</span>
            <StatusChip tone={deliveryStatusTone[run.deliveryStatus]}>
              {deliveryStatusLabel[run.deliveryStatus]}
            </StatusChip>
            {canRetryDispatch && (
              <button
                type="button"
                className="button button-primary button-sm"
                disabled={retryingDispatch}
                onClick={() => void handleRetryDispatch()}
              >
                <IconRefresh size={14} />
                <span>{retryingDispatch ? "Mengirim ulang…" : "Retry Dispatch"}</span>
              </button>
            )}
          </div>
        )}
        <div className="flex items-center gap-[10px]">
          <span className="text-[0.78rem] font-semibold text-muted">Environment</span>
          <span className={`artifact-badge ${isFixtureRun ? "artifact-badge-draft" : "artifact-badge-version"}`}>
            {envLabel}
          </span>
        </div>
        <div className="flex items-center gap-[10px]">
          <span className="text-[0.78rem] font-semibold text-muted">{isAutomationRun ? "Mode eksekusi" : "Ekspor hasil"}</span>
          <span className="inline-flex items-center gap-[5px] max-w-full px-[9px] py-[4px] rounded-full text-[0.72rem] font-semibold leading-[1.3] [overflow-wrap:anywhere] border border-done-border bg-done-soft text-done-text">
            {isAutomationRun
              ? "Playwright via OpenBot"
              : isXlsxRun
                ? "Workbook XLSX versi baru (Draft)"
                : "CSV hasil terpisah"}
          </span>
        </div>
      </section>

      {retryDispatchMessage && (
        <p className="banner banner-info mb-[14px]" role="status">{retryDispatchMessage}</p>
      )}

      {retryDispatchError && (
        <p className="banner banner-error mb-[14px]" role="alert">{retryDispatchError}</p>
      )}

      {run.lastError && (
        <div className="banner banner-error mb-[14px]" role="alert">
          <strong>Kesalahan terakhir</strong>
          <p className="preserve-lines">{run.lastError}</p>
        </div>
      )}

      {isAutomationRun ? (
        <div className="banner banner-info" role="note">
          <strong>Sesi Playwright via OpenBot ({envLabel}).</strong>
          <p>
            Status sesi dan hasil per test case diperbarui otomatis selama eksekusi. Unduh hasil testing maupun skrip Playwright setelah agent selesai mengunggahnya.
          </p>
        </div>
      ) : isFixtureRun ? (
        <div className="banner banner-warn" role="note">
          <strong>Hasil fixture sintetis — bukan hasil pengujian situs target asli.</strong>
          <p>
            Dokumen sumber tetap tersimpan utuh dan tidak pernah ditimpa. {isXlsxRun
              ? "Ekspor XLSX hanya menulis hasil Lulus/Gagal dari sesi ini ke versi baru berstatus Draft; case Terblokir/Dilewati tetap dibiarkan."
              : "File CSV hasil diunduh terpisah dari CSV sumber."}
          </p>
        </div>
      ) : (
        <div className="banner banner-info" role="note">
          <strong>Hasil skenario tetap baca-saja pada environment terdaftar ({envLabel}).</strong>
          <p>
            Gangguan koneksi, interaksi klik yang belum didukung, atau target yang belum siap dicatat sebagai <strong>Terblokir</strong> (terpisah dari kegagalan assertion aplikasi). Dokumen sumber tetap utuh dan terpisah dari file hasil.
          </p>
        </div>
      )}

      {isAutomationRun && (
        <section id="automation-artifacts" className="panel mb-[18px] border-brand-border" aria-labelledby="automation-artifacts-title">
          <div className="panel-head">
            <div>
              <div className="flex items-center gap-[7px] flex-wrap">
                <IconSpreadsheet size={18} />
                <h2 id="automation-artifacts-title">Artefak Hasil Automation</h2>
              </div>
              <p className="panel-lede">
                Unduh hasil test case terbaru (`.xlsx`) dan skrip Playwright (`.zip` / `.spec.ts`) yang dihasilkan oleh Agent.
              </p>
            </div>
            <div className="flex items-center gap-[8px] flex-wrap">
              <button
                type="button"
                className="button button-download button-sm max-[460px]:w-full"
                disabled={downloading !== null}
                onClick={() => void handleDownloadAutomationArtifact("automation_workbook")}
              >
                <IconDownload size={14} />
                <span>{downloading === "automation_workbook" ? "Mengunduh…" : "Unduh Hasil (.xlsx)"}</span>
              </button>
              <button
                type="button"
                className="button button-download button-sm max-[460px]:w-full"
                disabled={downloading !== null}
                onClick={() => void handleDownloadAutomationArtifact("automation_bundle")}
              >
                <IconDownload size={14} />
                <span>{downloading === "automation_bundle" ? "Mengunduh…" : "Unduh Skrip Playwright (.zip/.spec.ts)"}</span>
              </button>
              {run.sourceKind === "job_version" && (
                <button
                  type="button"
                  className="button button-quiet button-sm max-[460px]:w-full"
                  disabled={promotingWorkbook || downloading !== null}
                  onClick={() => void handlePromoteWorkbook()}
                >
                  <IconSpreadsheet size={14} />
                  <span>{promotingWorkbook ? "Menyimpan ke deliverable…" : "Simpan ke Versi Deliverable"}</span>
                </button>
              )}
            </div>
          </div>

          {artifactNotice && (
            <p className="banner banner-info m-0 mb-[10px]" role="status">{artifactNotice}</p>
          )}

          {artifactError && (
            <p className="banner banner-error m-0 mb-[10px]" role="alert">{artifactError}</p>
          )}

          {promoteError && (
            <p className="banner banner-error m-0 mb-[10px]" role="alert">{promoteError}</p>
          )}

          {promotedWorkbook && (
            <div className="mt-[10px] px-[16px] py-[14px] border border-done-border rounded-[12px] bg-done-soft text-done-text" role="status">
              <div className="flex items-center justify-between gap-[12px] flex-wrap">
                <div>
                  <strong>
                    {promotedWorkbook.replay
                      ? "Workbook hasil sudah tersimpan sebagai versi deliverable (replay)."
                      : "Workbook hasil berhasil disimpan ke versi deliverable baru."}
                  </strong>
                  <p className="mt-[4px] mb-0 text-[0.78rem]">
                    ID Versi: <span className="mono">{promotedWorkbook.versionId}</span>
                  </p>
                </div>
                {run.jobId && (
                  <Link className="button button-quiet button-sm" href={`/job/${run.jobId}`}>
                    Lihat di riwayat job
                  </Link>
                )}
              </div>
            </div>
          )}
        </section>
      )}

      {run.summary && (
        <section className="mb-[18px] bg-surface px-[16px] py-[14px]" aria-labelledby="run-summary-title">
          <h2 id="run-summary-title">Ringkasan eksekusi</h2>
          <p className="preserve-lines mt-[6px] mb-0 text-[0.84rem] leading-[1.55] text-muted" role="status">{run.summary}</p>
        </section>
      )}

      {!isAutomationRun && isXlsxRun && (
        <section id="xlsx-export" className="panel mb-[18px] border-brand-border" aria-labelledby="xlsx-export-title">
          <div className="panel-head">
            <div>
              <div className="flex items-center gap-[7px] flex-wrap">
                <IconSpreadsheet size={18} />
                <h2 id="xlsx-export-title">Ekspor Workbook Hasil XLSX (Versi Baru)</h2>
              </div>
              <p className="panel-lede">
                Menulis hanya case <strong>Lulus/Gagal</strong> ({executedPassedOrFailedCount} case dengan hasil aktual) ke kolom <span className="mono">ACTUAL RESULT</span> dan <span className="mono">STATUS</span> pada versi workbook baru berstatus <strong>Draft</strong>.{" "}
                {run.sourceKind === "uploaded_xlsx"
                  ? "Workbook unggahan asli di penyimpanan privat tidak diubah dan TC ID kosong tetap kosong."
                  : `Versi sumber v${run.versionNumber} tidak diubah dan TC ID kosong tetap kosong.`}
              </p>
            </div>
            <div className="flex items-center gap-[8px] flex-wrap">
              <button
                type="button"
                className="button button-primary button-sm max-[460px]:w-full"
                disabled={!canTriggerXlsxExport}
                onClick={() => void handleExportXlsx()}
              >
                <IconSpreadsheet size={14} />
                <span>{exportingXlsx ? "Menyimpan versi XLSX…" : exportedXlsx ? "Periksa / muat ulang versi XLSX" : "Simpan versi hasil XLSX"}</span>
              </button>
              <button
                type="button"
                className="button button-download button-sm max-[460px]:w-full"
                disabled={downloading !== null || run.status !== "completed"}
                onClick={() => void handleDownloadXlsx("xlsx_run")}
              >
                <IconDownload size={14} />
                <span>{downloading === "xlsx_run" ? "Mengunduh…" : "Unduh XLSX hasil"}</span>
              </button>
            </div>
          </div>

          {run.status === "completed" && executedPassedOrFailedCount === 0 && (
            <p className="banner banner-warn m-0" role="note">
              Sesi ini belum memiliki case <strong>Lulus</strong> atau <strong>Gagal</strong> dengan hasil aktual. Case Terblokir/Dilewati tidak ditulis ke workbook.
            </p>
          )}

          {exportXlsxError && (
            <p className="banner banner-error m-0" role="alert">{exportXlsxError}</p>
          )}

          {exportedXlsx && (
            <div className="mt-[12px] px-[16px] py-[14px] border border-brand-border rounded-[12px] bg-brand-soft" role="status">
              <div className="flex items-start justify-between gap-[12px] flex-wrap">
                <div>
                  <div className="flex items-center gap-[7px] flex-wrap">
                    <strong>Versi hasil XLSX siap diunduh</strong>
                    <span className="artifact-badge artifact-badge-version mono">v{exportedXlsx.version.versionNumber}</span>
                    <span className={`artifact-badge artifact-badge-${exportedXlsx.version.documentStatus}`}>
                      {exportedXlsx.version.documentStatus === "final" ? "Final" : "Draft"}
                    </span>
                    {exportedXlsx.replay && (
                      <span className="artifact-badge artifact-badge-archived">Versi sudah ada (replay)</span>
                    )}
                  </div>
                  <p className="mt-[4px] mb-0 text-muted text-[0.77rem]">
                    {exportedXlsx.version.fileName} · {formatBytes(exportedXlsx.version.sizeBytes)} · SHA-256{" "}
                    <span className="mono">{exportedXlsx.version.sha256.slice(0, 12)}…</span>
                  </p>
                </div>
                <div className="flex items-center gap-[8px] flex-wrap">
                  <button
                    type="button"
                    className="button button-download button-sm max-[460px]:w-full"
                    disabled={downloading !== null}
                    onClick={() => void handleDownloadXlsx("xlsx_run")}
                  >
                    <IconDownload size={14} />
                    <span>
                      {downloading === "xlsx_run"
                        ? "Mengunduh…"
                        : exportedXlsx.version.jobId
                          ? "Unduh via sesi"
                          : `Unduh workbook hasil v${exportedXlsx.version.versionNumber} (.xlsx)`}
                    </span>
                  </button>
                  {exportedXlsx.version.jobId && (
                    <>
                      <button
                        type="button"
                        className="button button-download button-sm max-[460px]:w-full"
                        disabled={downloading !== null}
                        onClick={() => void handleDownloadXlsx("xlsx_version")}
                      >
                        <IconDownload size={14} />
                        <span>{downloading === "xlsx_version" ? "Mengunduh…" : `Unduh versi v${exportedXlsx.version.versionNumber}`}</span>
                      </button>
                      <Link className="button button-quiet button-sm max-[460px]:w-full" href={`/job/${exportedXlsx.version.jobId}`}>
                        Lihat di riwayat job
                      </Link>
                    </>
                  )}
                </div>
              </div>
            </div>
          )}
        </section>
      )}

      <section className="panel" aria-labelledby="run-results-title">
        <div className="panel-head">
          <div>
            <h2 id="run-results-title">Hasil per test case</h2>
            <p className="panel-lede">
              {run.counts.total} total · {run.counts.passed} lulus · {run.counts.failed} gagal · {run.counts.blocked} terblokir · {run.counts.skipped} dilewati
            </p>
          </div>
          <div className="flex items-center gap-[8px] flex-wrap">
            {!isAutomationRun && !isXlsxRun && (
              <button
                type="button"
                className="button button-download button-sm max-[460px]:w-full"
                disabled={downloading !== null || run.status !== "completed"}
                onClick={() => void handleDownload("export")}
              >
                <IconDownload size={14} />
                <span>{downloading === "export" ? "Mengunduh…" : "Unduh hasil diperbarui (.csv)"}</span>
              </button>
            )}
            <button
              type="button"
              className="button button-download button-sm max-[460px]:w-full"
              disabled={downloading !== null}
              onClick={() => void handleDownload("source")}
            >
              {downloading === "source" ? "Mengunduh…" : isXlsxRun ? "Unduh sumber asli (.xlsx)" : "Unduh sumber asli (.csv)"}
            </button>
            <button type="button" className="button button-quiet button-sm max-[460px]:w-full" onClick={() => void load()}>
              <IconRefresh size={14} />
              <span>Muat ulang</span>
            </button>
            {run.jobId && <Link className="button button-quiet button-sm max-[460px]:w-full" href={`/job/${run.jobId}`}>Lihat job asal</Link>}
          </div>
        </div>

        {downloadError && <p className="banner banner-error" role="alert">{downloadError}</p>}

        <div className="flex items-center gap-[6px] flex-wrap mb-[14px]" role="group" aria-label="Filter status case">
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
              className={`px-[12px] py-[6px] rounded-full border text-[0.76rem] font-semibold transition-[background-color,border-color,color] duration-150 max-md:min-h-[44px] ${caseFilter === key ? "border-brand bg-brand text-white" : "border-border-strong bg-surface text-ink-secondary hover:bg-surface-subtle"}`}
              aria-pressed={caseFilter === key}
              onClick={() => setCaseFilter(key)}
            >
              {label}
            </button>
          ))}
        </div>

        {visibleCases.length === 0 ? (
          <p className="empty-inline">Tidak ada case dengan status ini.</p>
        ) : (
          <ol className="list-none m-0 p-0 flex flex-col gap-[10px]">
            {visibleCases.map(item => (
              <li
                className="px-[16px] py-[14px] border border-border rounded-[12px] bg-surface-subtle data-[status=failed]:border-danger-border data-[status=failed]:bg-[#fff9f9] data-[status=blocked]:border-warn-border data-[status=blocked]:bg-[#fffdf5]"
                key={item.runCaseId}
                data-status={item.status}
              >
                <div className="flex items-start justify-between gap-[10px] flex-wrap">
                  <div className="flex items-center gap-[7px] flex-wrap">
                    <strong className="mono">{item.caseKey}</strong>
                    <span>{item.caseTitle}</span>
                    <StatusChip tone={caseStatusTone[item.status]}>{caseStatusLabel[item.status]}</StatusChip>
                  </div>
                  <div className="flex items-center gap-[8px]">
                    <span className="mono text-muted text-[0.76rem]">{formatDuration(item.durationMs)}</span>
                    {item.bugDraftId && (
                      <Link className="button button-quiet min-h-[32px] px-[10px] py-[5px] text-[0.74rem]" href={`/testing/bug-drafts/${item.bugDraftId}`}>
                        Draf Bug Report
                      </Link>
                    )}
                  </div>
                </div>

                <p className="mt-[6px] mb-0 text-muted text-[0.77rem]">
                  Skenario:{" "}
                  {item.scenarioId
                    ? <><strong className="mono">{item.scenarioId}</strong> ({item.scenarioTitle})</>
                    : <span>Tanpa mapping skenario fixture pradefinisi</span>}
                  {item.finishedAt && <> · Selesai {formatDateTime(item.finishedAt)}</>}
                </p>

                <dl className="mt-[10px] mb-0 grid gap-[6px] text-[0.81rem]">
                  {summarizeActionPlan(item.actionPlan, item.stagingPlan) && (
                    <div className="grid grid-cols-[122px_minmax(0,1fr)] gap-[10px] max-md:grid-cols-1 max-md:gap-[3px]">
                      <dt className="text-muted text-[0.73rem] font-semibold">Rencana aksi</dt>
                      <dd className="mono m-0 text-ink">{summarizeActionPlan(item.actionPlan, item.stagingPlan)}</dd>
                    </div>
                  )}
                  <div className="grid grid-cols-[122px_minmax(0,1fr)] gap-[10px] max-md:grid-cols-1 max-md:gap-[3px]">
                    <dt className="text-muted text-[0.73rem] font-semibold">Expected</dt>
                    <dd className="preserve-lines m-0 text-ink">{item.expected || item.referenceExpected || "—"}</dd>
                  </div>
                  <div className="grid grid-cols-[122px_minmax(0,1fr)] gap-[10px] max-md:grid-cols-1 max-md:gap-[3px]">
                    <dt className="text-muted text-[0.73rem] font-semibold">Actual</dt>
                    <dd className="preserve-lines m-0 text-ink">{item.actual || "—"}</dd>
                  </div>
                  {item.evidenceSummary && (
                    <div className="grid grid-cols-[122px_minmax(0,1fr)] gap-[10px] max-md:grid-cols-1 max-md:gap-[3px]">
                      <dt className="text-muted text-[0.73rem] font-semibold">Bukti</dt>
                      <dd className="preserve-lines m-0 text-ink">{item.evidenceSummary}</dd>
                    </div>
                  )}
                  {item.errorMessage && (
                    <div className="grid grid-cols-[122px_minmax(0,1fr)] gap-[10px] max-md:grid-cols-1 max-md:gap-[3px]">
                      <dt className="text-muted text-[0.73rem] font-semibold">Pesan error</dt>
                      <dd className="preserve-lines m-0 text-danger-text">{item.errorMessage}</dd>
                    </div>
                  )}
                  {safeEvidenceUrl(item.evidenceUrl) && (
                    <div className="grid grid-cols-[122px_minmax(0,1fr)] gap-[10px] max-md:grid-cols-1 max-md:gap-[3px]">
                      <dt className="text-muted text-[0.73rem] font-semibold">Tautan bukti</dt>
                      <dd className="m-0">
                        <a
                          href={safeEvidenceUrl(item.evidenceUrl)!}
                          target="_blank"
                          rel="noopener noreferrer"
                          className="link-button break-all"
                        >
                          {safeEvidenceUrl(item.evidenceUrl)}
                        </a>
                      </dd>
                    </div>
                  )}
                  {(item.blockReason || item.translationReason) && (
                    <div className="grid grid-cols-[122px_minmax(0,1fr)] gap-[10px] max-md:grid-cols-1 max-md:gap-[3px]">
                      <dt className="text-muted text-[0.73rem] font-semibold">{item.blockReason ? "Alasan terblokir" : "Catatan translasi"}</dt>
                      <dd className={`preserve-lines m-0 ${item.blockReason ? "text-warn-text font-semibold" : "text-ink"}`}>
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
        <section className="panel mt-[18px]" aria-labelledby="session-bug-drafts-title">
          <div className="panel-head">
            <div>
              <h2 id="session-bug-drafts-title">Draf Bug Report terkait sesi ini ({bugDrafts.length})</h2>
              <p className="panel-lede">Hanya kegagalan assertion dengan bukti yang membuat atau menautkan draf Bug Report.</p>
            </div>
          </div>
          <ul className="list-none m-0 p-0 flex flex-col gap-[10px]">
            {bugDrafts.map(draft => (
              <li key={draft.bugDraftId} className="px-[14px] py-[13px] border border-border rounded-[12px] bg-surface-subtle flex flex-col gap-[6px] items-start">
                <div className="flex items-center gap-[7px] flex-wrap">
                  <strong className="mono">{draft.caseKey}</strong>
                  <span className="artifact-badge artifact-badge-draft">Draft</span>
                  <span className="artifact-badge artifact-badge-archived">{draft.occurrenceCount}× sesi</span>
                </div>
                <p className="m-0 text-[0.85rem] font-[650] text-ink">{draft.title}</p>
                <p className="mt-[5px] mb-0 text-muted text-[0.77rem]">{draft.evidenceSummary}</p>
                <Link className="link-button" href={`/testing/bug-drafts/${draft.bugDraftId}`}>
                  Buka draf Bug Report
                </Link>
              </li>
            ))}
          </ul>
        </section>
      )}
    </DashboardShell>
  );
}
