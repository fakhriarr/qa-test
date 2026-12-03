"use client";

import Link from "next/link";
import { useCallback, useEffect, useRef, useState } from "react";
import {
  canReconcile, isTerminal,
  type Job, type JobResponse,
} from "@/contracts";
import {
  deliverableCatalog,
  type Deliverable, type DeliverableVersion, type DocumentStatus, type RevisionGrant, type Submission,
} from "@/contracts/requests";
import { apiRequest, downloadDeliverable, errorText, HttpError } from "@/components/api-client";
import DashboardShell from "@/components/dashboard-shell";
import { IconBolt, IconDownload, IconRefresh } from "@/components/icons";
import LocalWorkbookGeneratorPanel from "@/components/local-workbook-generator-panel";
import type { SessionContext } from "@/components/session-gate";
import TestRunsPanel from "@/components/test-runs-panel";
import { isValidUuid, resolveJobDeliveryGuidance } from "@/components/testing-generator-client";
import { StatusChip, formatBytes, formatDateTime, shortId, type Tone } from "@/components/ui";

const deliveryLabel: Record<Job["deliveryStatus"], string> = {
  not_sent: "Belum dikirim",
  sending: "Mengirim ke QA",
  accepted: "Diterima agent QA",
  failed: "Pengiriman gagal",
  unknown: "Pengiriman belum pasti",
};
const deliveryTone: Record<Job["deliveryStatus"], Tone> = {
  not_sent: "neutral", sending: "info", accepted: "info", failed: "problem", unknown: "problem",
};
const executionLabel: Record<Job["executionStatus"], string> = {
  not_started: "Belum dimulai", running: "Sedang diproses", succeeded: "Selesai", failed: "Gagal",
};
const executionTone: Record<Job["executionStatus"], Tone> = {
  not_started: "neutral", running: "active", succeeded: "done", failed: "problem",
};
const environmentLabel: Record<Submission["environment"], string> = {
  development: "Development", staging: "Staging", production: "Production", other: "Lainnya",
};
const itemTone: Record<Deliverable["status"], Tone> = { pending: "neutral", ready: "done", failed: "problem" };
const itemLabel: Record<Deliverable["status"], string> = { pending: "Menunggu", ready: "Siap diunduh", failed: "Gagal" };
const documentStatusLabel: Record<DocumentStatus, string> = { draft: "Draft", final: "Final" };
const outcomeLabel = { pass: "Sesuai", fail: "Tidak sesuai", blocked: "Terhalang" } as const;
const outcomeToneClass = {
  pass: "bg-done-soft text-done-text",
  fail: "bg-danger-soft text-danger-text",
  blocked: "bg-warn-soft text-warn-text",
} as const;

type Progress = { request: Submission | null; items: Deliverable[]; ready: number; total: number; partial: boolean };
type Action = "dispatch" | "retry" | "reconcile";
type GrantResponse = { grant: RevisionGrant };

function safeApiDownloadPath(candidate: string | null | undefined, fallback: string): string {
  if (candidate && candidate.startsWith("/api/v1/") && !candidate.startsWith("//")) return candidate;
  return fallback;
}

function shortChecksum(sha256: string | null | undefined): string | null {
  if (!sha256) return null;
  return `${sha256.slice(0, 12)}…`;
}

export default function JobDetail({ jobId, context }: { jobId: string; context: SessionContext }) {
  const { user, signal, onAuthFailure, onLogout } = context;

  const [job, setJob] = useState<Job | null>(null);
  const [progress, setProgress] = useState<Progress | null>(null);
  const [state, setState] = useState<"loading" | "ready" | "missing" | "error">("loading");
  const [error, setError] = useState("");
  const [notice, setNotice] = useState<{ kind: "info" | "error"; text: string } | null>(null);
  const [busy, setBusy] = useState<Action | null>(null);
  const [downloading, setDownloading] = useState<string | null>(null);
  const [downloadError, setDownloadError] = useState("");
  const [expandedHistory, setExpandedHistory] = useState<Record<string, boolean>>({});
  const [issuingGrant, setIssuingGrant] = useState<string | null>(null);
  const [grants, setGrants] = useState<Record<string, RevisionGrant>>({});
  const [grantErrors, setGrantErrors] = useState<Record<string, string>>({});
  const [revealedTokens, setRevealedTokens] = useState<Record<string, boolean>>({});
  const [copyFeedback, setCopyFeedback] = useState<Record<string, string>>({});
  const [stale, setStale] = useState(false);
  const [initialReqId, setInitialReqId] = useState<string | null>(null);
  const seq = useRef(0);

  useEffect(() => {
    try {
      const candidate = new URLSearchParams(window.location.search).get("requirementFileId");
      if (isValidUuid(candidate)) setInitialReqId(candidate);
    } catch { /* abaikan query invalid */ }
  }, []);

  const load = useCallback(async (quiet = false) => {
    const current = ++seq.current;
    if (!quiet) setState("loading");
    try {
      const [jobResult, progressResult] = await Promise.all([
        apiRequest<JobResponse>(`/jobs/${encodeURIComponent(jobId)}`, { signal }),
        apiRequest<Progress>(`/jobs/${encodeURIComponent(jobId)}/deliverables`, { signal }),
      ]);
      if (current !== seq.current) return;
      setJob(jobResult.job);
      setProgress(progressResult);
      setStale(false);
      setState("ready");
      setError("");
    } catch (caught) {
      if (current !== seq.current) return;
      if (signal.aborted || onAuthFailure(caught)) return;
      if (caught instanceof HttpError && caught.status === 404) {
        setState("missing");
        return;
      }
      setError(errorText(caught));
      if (!quiet) setState("error");
      else setStale(true);
    }
  }, [jobId, signal, onAuthFailure]);

  useEffect(() => { void load(); return () => { seq.current++; }; }, [load]);

  useEffect(() => {
    if (!job || isTerminal(job)) return;
    const watch = job.deliveryStatus === "sending" || job.deliveryStatus === "accepted" || job.executionStatus === "running";
    if (!watch) return;
    const timer = window.setInterval(() => { void load(true); }, 5000);
    return () => window.clearInterval(timer);
  }, [job, load]);

  async function act(action: Action) {
    if (!job || busy) return;
    setBusy(action);
    setNotice(null);
    try {
      const result = await callJobAction(job.jobId, action);
      setJob(result.job);
      setStale(false);
      setNotice({ kind: "info", text: action === "dispatch" ? "Permintaan dikirim ke agent QA." : "Status diperbarui." });
      void load(true);
    } catch (caught) {
      if (signal.aborted || onAuthFailure(caught)) return;
      setStale(true);
      setNotice({
        kind: "error",
        text: caught instanceof HttpError && caught.status === 409
          ? `Status berubah atau tindakan tidak diizinkan. ${errorText(caught)}`
          : `Hasil tindakan belum dapat dipastikan. ${errorText(caught)} Status dimuat ulang tanpa mengulang pengiriman.`,
      });
      void load(true);
    } finally {
      setBusy(null);
    }
  }

  async function downloadItem(item: Deliverable) {
    if (downloading || !item.fileName) return;
    const fallback = `/api/v1/jobs/${encodeURIComponent(jobId)}/deliverables/${encodeURIComponent(item.deliverableId)}`;
    const path = safeApiDownloadPath(item.downloadUrl, fallback);
    setDownloading(item.deliverableId);
    setDownloadError("");
    try {
      await downloadDeliverable(path, item.fileName, signal);
    } catch (caught) {
      if (!signal.aborted && !onAuthFailure(caught)) setDownloadError(errorText(caught));
    } finally {
      setDownloading(null);
    }
  }

  async function downloadVersion(item: Deliverable, version: DeliverableVersion) {
    if (downloading || !version.fileName) return;
    const fallback = `/api/v1/jobs/${encodeURIComponent(jobId)}/deliverables/${encodeURIComponent(item.deliverableId)}/versions/${encodeURIComponent(version.versionId)}`;
    const path = safeApiDownloadPath(version.downloadUrl, fallback);
    const key = `version:${version.versionId}`;
    setDownloading(key);
    setDownloadError("");
    try {
      await downloadDeliverable(path, version.fileName, signal);
    } catch (caught) {
      if (!signal.aborted && !onAuthFailure(caught)) setDownloadError(errorText(caught));
    } finally {
      setDownloading(null);
    }
  }

  async function issueRevisionGrant(item: Deliverable) {
    if (issuingGrant || item.status !== "ready") return;
    setIssuingGrant(item.deliverableId);
    setGrantErrors(current => {
      const next = { ...current };
      delete next[item.deliverableId];
      return next;
    });
    try {
      const result = await apiRequest<GrantResponse>(
        `/jobs/${encodeURIComponent(jobId)}/deliverables/${encodeURIComponent(item.deliverableId)}/revision-grants`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: "{}",
          signal,
        },
      );
      setGrants(current => ({ ...current, [item.deliverableId]: result.grant }));
      setRevealedTokens(current => ({ ...current, [item.deliverableId]: false }));
      setCopyFeedback(current => {
        const next = { ...current };
        delete next[item.deliverableId];
        return next;
      });
    } catch (caught) {
      if (signal.aborted || onAuthFailure(caught)) return;
      setGrantErrors(current => ({ ...current, [item.deliverableId]: errorText(caught) }));
    } finally {
      setIssuingGrant(null);
    }
  }

  function dismissGrant(deliverableId: string) {
    setGrants(current => {
      const next = { ...current };
      delete next[deliverableId];
      return next;
    });
    setRevealedTokens(current => {
      const next = { ...current };
      delete next[deliverableId];
      return next;
    });
    setCopyFeedback(current => {
      const next = { ...current };
      delete next[deliverableId];
      return next;
    });
  }

  async function copyGrantField(deliverableId: string, label: string, value: string) {
    try {
      await navigator.clipboard.writeText(value);
      setCopyFeedback(current => ({ ...current, [deliverableId]: `${label} disalin ke papan klip.` }));
    } catch {
      setCopyFeedback(current => ({ ...current, [deliverableId]: `Salin otomatis tidak tersedia; salin ${label.toLowerCase()} secara manual.` }));
    }
  }

  if (state === "loading") {
    return (
      <DashboardShell active="generate" userEmail={user.email} onLogout={onLogout}>
        <div className="empty-box" role="status"><strong>Memuat detail permintaan…</strong></div>
      </DashboardShell>
    );
  }

  if (state === "missing") {
    return (
      <DashboardShell active="generate" userEmail={user.email} onLogout={onLogout}>
        <section className="panel max-w-[560px] mx-auto my-[40px] p-[28px]" aria-labelledby="missing-title">
          <p className="eyebrow">GENERATE TEST CASE</p>
          <h1 id="missing-title">Permintaan tidak ditemukan</h1>
          <p className="mt-[10px] mb-[20px] text-muted text-[0.88rem] leading-[1.55]">Permintaan ini tidak tersedia untuk akunmu, atau tautannya salah. Hasil hanya bisa dibuka oleh pemilik akun.</p>
          <div className="actions"><Link className="button button-primary" href="/">Kembali ke ringkasan</Link></div>
        </section>
      </DashboardShell>
    );
  }

  if (state === "error" || !job) {
    return (
      <DashboardShell active="generate" userEmail={user.email} onLogout={onLogout}>
        <section className="panel max-w-[560px] mx-auto my-[40px] p-[28px]" aria-labelledby="error-title">
          <p className="eyebrow">GENERATE TEST CASE</p>
          <h1 id="error-title">Permintaan belum dapat dimuat</h1>
          <p className="mt-[10px] mb-[20px] text-muted text-[0.88rem] leading-[1.55]">{error}</p>
          <div className="actions">
            <button type="button" className="button button-primary" onClick={() => void load()}>Coba lagi</button>
            <Link className="button button-quiet" href="/">Kembali ke ringkasan</Link>
          </div>
        </section>
      </DashboardShell>
    );
  }

  const request = progress?.request ?? null;
  const items = progress?.items ?? [];
  const ready = progress?.ready ?? 0;
  const total = progress?.total ?? 0;
  const legacy = items.length === 0;
  const testCaseItem = items.find(item => item.kind === "test_case") ?? null;
  const deliveryGuidance = resolveJobDeliveryGuidance({
    deliveryStatus: job.deliveryStatus,
    ready,
    total,
    legacy,
    hasTestCaseDeliverable: Boolean(testCaseItem),
  });
  const leaseActive = job.leaseExpiresAt !== null && Date.parse(job.leaseExpiresAt) > Date.now();
  const canRetry = !isTerminal(job) && !leaseActive &&
    (job.deliveryStatus === "failed" || job.deliveryStatus === "unknown" || job.deliveryStatus === "sending");
  const canReconcileNow = canReconcile(job);

  return (
    <DashboardShell active="generate" userEmail={user.email} onLogout={onLogout}>
      <section className="page-header" aria-labelledby="detail-title">
        <div className="page-header-copy">
          <p className="eyebrow">GENERATE TEST CASE · #{shortId(job.jobId)}</p>
          <h1 id="detail-title" className="font-mono text-[clamp(1.15rem,2vw,1.48rem)] break-words">{job.targetUrl}</h1>
          <p className="page-subtitle">Dibuat {formatDateTime(job.createdAt)} · diperbarui {formatDateTime(job.updatedAt)}</p>
        </div>
        <div className="page-header-actions">
          <Link className="button button-quiet" href="/">Kembali ke ringkasan</Link>
        </div>
      </section>

      {notice && <div className={`banner banner-${notice.kind === "error" ? "error" : "info"}`} role={notice.kind === "error" ? "alert" : "status"}>{notice.text}</div>}
      {stale && <div className="banner banner-warn" role="status">Data mungkin sudah berubah. <button type="button" className="link-button" onClick={() => void load()}>Muat ulang</button></div>}

      <section className="panel flex items-center justify-between gap-[18px] flex-wrap px-[20px] py-[16px] mb-[18px]" aria-label="Status permintaan">
        <div className="flex items-center gap-[10px]">
          <span className="text-[0.78rem] font-semibold text-muted">Pengiriman</span>
          <StatusChip tone={stale ? "problem" : deliveryTone[job.deliveryStatus]}>
            {stale ? "Belum terverifikasi" : deliveryLabel[job.deliveryStatus]}
          </StatusChip>
        </div>
        <div className="flex items-center gap-[10px]">
          <span className="text-[0.78rem] font-semibold text-muted">Eksekusi</span>
          <StatusChip tone={stale ? "problem" : executionTone[job.executionStatus]}>
            {stale ? "Belum terverifikasi" : executionLabel[job.executionStatus]}
          </StatusChip>
        </div>
        {total > 0 && (
          <div className="flex items-center gap-[10px]">
            <span className="text-[0.78rem] font-semibold text-muted">Progres deliverable</span>
            <div className="flex items-center gap-[10px]">
              <div className="w-[120px] h-[7px] rounded-full bg-border overflow-hidden" role="img" aria-label={`${ready} dari ${total} hasil siap diunduh`}>
                <span className="block h-full bg-brand rounded-full transition-[width] duration-[240ms] ease-in-out" style={{ width: `${total === 0 ? 0 : Math.round((ready / total) * 100)}%` }} />
              </div>
              <strong className="mono">{ready}/{total}</strong>
            </div>
          </div>
        )}
      </section>

      {job.lastError && (
        <div className="banner banner-error" role="alert">
          <strong>Kesalahan terakhir</strong>
          <p>{job.lastError.message} <span className="mono">({job.lastError.code})</span></p>
        </div>
      )}

      {deliveryGuidance.showDispatchCta && (
        <section className="panel flex items-center justify-between gap-[18px] flex-wrap mb-[18px] border-brand-border bg-brand-soft" aria-labelledby="next-step-title">
          <div>
            <h2 id="next-step-title">
              {deliveryGuidance.mode === "partial_local_or_dispatch"
                ? `${ready} dari ${total} dokumen sudah siap (lokal)`
                : deliveryGuidance.mode === "generate_or_dispatch"
                  ? "Langkah berikutnya: susun workbook XLSX lokal atau kirim ke agent QA"
                  : "Langkah berikutnya: kirim ke agent QA"}
            </h2>
            <p className="panel-lede">
              {deliveryGuidance.mode === "partial_local_or_dispatch"
                ? `Masih ada ${total - ready} deliverable lain yang belum dibuat. Kamu dapat tetap memakai dokumen lokal yang sudah siap, atau mengirim permintaan ini ke agent QA jika membutuhkan deliverable lainnya.`
                : deliveryGuidance.mode === "generate_or_dispatch"
                  ? "Permintaan sudah tersimpan dan dibekukan. Susun draf workbook Test Case XLSX secara lokal di bagian Generator Workbook Lokal di bawah (tanpa mengirim ke agent QA), atau kirim ke agent QA jika diperlukan."
                  : `Permintaan sudah tersimpan dan dibekukan. Setelah dikirim, agent QA mulai mengerjakan ${total > 0 ? `${total} deliverable` : "deliverable"} yang diminta.`}
            </p>
          </div>
          <div className="flex items-center gap-[8px] flex-wrap">
            {deliveryGuidance.mode === "generate_or_dispatch" && (
              <a className="button button-primary max-[460px]:w-full" href="#local-generator">
                Susun Workbook Lokal
              </a>
            )}
            <button
              type="button"
              className={`button max-[460px]:w-full ${deliveryGuidance.mode === "dispatch_only" ? "button-primary" : "button-quiet"}`}
              onClick={() => void act("dispatch")}
              disabled={busy !== null || stale}
            >
              {busy === "dispatch"
                ? "Mengirim…"
                : deliveryGuidance.mode === "dispatch_only"
                  ? "Kirim ke QA"
                  : "Kirim ke QA (opsional)"}
            </button>
          </div>
        </section>
      )}

      <div className="grid grid-cols-[minmax(0,1.55fr)_minmax(300px,1fr)] items-start gap-[18px] max-[1180px]:grid-cols-1">
        <section className="panel" aria-labelledby="results-title">
          <div className="panel-head">
            <div>
              <h2 id="results-title">Dokumen Hasil (Deliverable)</h2>
              <p className="panel-lede">{deliveryGuidance.deliverablesLede}</p>
            </div>
          </div>

          {downloadError && <p className="banner banner-error" role="alert">{downloadError}</p>}
          {progress?.partial && <p className="banner banner-warn">Eksekusi sudah berakhir, tetapi hanya sebagian hasil tersedia. File yang siap tetap bisa diunduh.</p>}

          {total > 0 && (
            <ul className="list-none m-0 p-0 flex flex-col">
              {items.map(item => {
                const versions = item.versions ?? [];
                const olderVersions = versions.filter(version => !version.isActive);
                const activeVersion = versions.find(version => version.isActive) ?? null;
                const activeVersionNumber = item.activeVersionNumber ?? activeVersion?.versionNumber ?? null;
                const docStatus = item.documentStatus ?? activeVersion?.documentStatus ?? null;
                const historyOpen = expandedHistory[item.deliverableId] ?? olderVersions.length > 0;
                const grant = grants[item.deliverableId] ?? null;
                const grantError = grantErrors[item.deliverableId] ?? "";
                const tokenVisible = revealedTokens[item.deliverableId] ?? false;
                const activeChecksum = shortChecksum(item.sha256);

                return (
                  <li className="flex flex-col gap-[12px] py-[16px] border-t border-border first:border-t-0 first:pt-0" key={item.deliverableId} data-status={item.status}>
                    <div className="flex items-start justify-between gap-[14px] flex-wrap">
                      <div className="min-w-0 flex-[1_1_240px]">
                        <div className="flex items-center gap-[8px] flex-wrap">
                          <strong>{deliverableCatalog[item.kind].label}</strong>
                          <StatusChip tone={itemTone[item.status]}>{itemLabel[item.status]}</StatusChip>
                          {item.status === "ready" && activeVersionNumber !== null && (
                            <span className="artifact-badge artifact-badge-version mono">v{activeVersionNumber} aktif</span>
                          )}
                          {item.status === "ready" && docStatus && (
                            <span
                              className={`artifact-badge artifact-badge-${docStatus}`}
                              title="Status dokumen ini terpisah dari status eksekusi job"
                            >
                              {documentStatusLabel[docStatus]}
                            </span>
                          )}
                        </div>
                        <p className="mt-[5px] mb-0 text-muted text-[0.78rem]">
                          {item.status === "ready" ? (
                            <>
                              {item.fileName} · {formatBytes(item.sizeBytes)} · {formatDateTime(item.readyAt)}
                              {activeChecksum && <> · <span className="mono">SHA-256 {activeChecksum}</span></>}
                            </>
                          ) : item.status === "failed"
                            ? "Agent QA tidak mengirim file ini. Coba kirim ulang dari tindakan di samping."
                            : item.kind === "test_case" && job.deliveryStatus === "not_sent"
                              ? "Belum dibuat — susun lewat Generator Workbook Lokal di bawah atau kirim ke agent QA."
                              : "Menunggu agent QA mengirim file ini."}
                        </p>
                        {item.status === "ready" && activeVersion?.revisionNote && (
                          <p className="mt-[6px] mb-0 text-ink-secondary text-[0.8rem]">{activeVersion.revisionNote}</p>
                        )}
                      </div>

                      {item.status === "ready" && item.downloadUrl ? (
                        <div className="flex items-center gap-[8px] flex-wrap">
                          <button
                            className="button button-primary button-sm max-[460px]:w-full"
                            type="button"
                            disabled={downloading !== null}
                            onClick={() => void downloadItem(item)}
                          >
                            <IconDownload size={14} />
                            <span>
                              {downloading === item.deliverableId
                                ? "Mengunduh…"
                                : activeVersionNumber !== null
                                  ? `Unduh v${activeVersionNumber}`
                                  : "Unduh"}
                            </span>
                          </button>
                          {item.kind === "test_case" && activeVersion && (
                            <Link
                              className="button button-quiet button-sm max-[460px]:w-full"
                              href={`/testing?source=job_version&jobId=${encodeURIComponent(job.jobId)}&deliverableId=${encodeURIComponent(item.deliverableId)}&versionId=${encodeURIComponent(activeVersion.versionId)}`}
                            >
                              <IconBolt size={14} />
                              <span>Jalankan di Automation</span>
                            </Link>
                          )}
                          <button
                            className="button button-quiet button-sm max-[460px]:w-full"
                            type="button"
                            disabled={issuingGrant !== null || stale}
                            onClick={() => void issueRevisionGrant(item)}
                          >
                            {issuingGrant === item.deliverableId ? "Menerbitkan…" : "Izin revisi agent"}
                          </button>
                        </div>
                      ) : (
                        <span className="text-muted" aria-hidden="true">—</span>
                      )}
                    </div>

                    {grantError && (
                      <p className="banner banner-error m-0" role="alert">
                        Izin revisi belum dapat diterbitkan. {grantError}
                      </p>
                    )}

                    {grant && (
                      <div className="px-[16px] py-[14px] border border-brand-border rounded-[12px] bg-brand-soft" role="region" aria-label={`Izin revisi ${deliverableCatalog[item.kind].label}`}>
                        <div className="flex items-start justify-between gap-[12px] flex-wrap">
                          <div>
                            <strong>Izin revisi sementara siap digunakan</strong>
                            <p className="mt-[4px] mb-0 text-muted text-[0.77rem]">
                              Berbasis v{grant.activeVersionNumber} · berlaku sampai {formatDateTime(grant.expiresAt)} · status dokumen default:{" "}
                              <strong>{documentStatusLabel[grant.documentStatusDefault]}</strong>
                            </p>
                          </div>
                          <button type="button" className="link-button" onClick={() => dismissGrant(item.deliverableId)}>
                            Tutup &amp; bersihkan
                          </button>
                        </div>

                        <div className="grid gap-[10px] mt-[12px]">
                          <div className="flex flex-col gap-[5px]">
                            <label className="text-[0.75rem] font-semibold text-ink-secondary" htmlFor={`grant-url-${item.deliverableId}`}>URL unggah revisi</label>
                            <div className="flex items-center gap-[8px] flex-wrap">
                              <input
                                id={`grant-url-${item.deliverableId}`}
                                className="input mono flex-[1_1_220px] min-w-0 bg-surface"
                                type="text"
                                readOnly
                                value={grant.uploadUrl}
                              />
                              <button
                                type="button"
                                className="button button-quiet button-sm"
                                onClick={() => void copyGrantField(item.deliverableId, "URL revisi", grant.uploadUrl)}
                              >
                                Salin URL
                              </button>
                            </div>
                          </div>

                          <div className="flex flex-col gap-[5px]">
                            <label className="text-[0.75rem] font-semibold text-ink-secondary" htmlFor={`grant-token-${item.deliverableId}`}>Token unggah (Bearer)</label>
                            <div className="flex items-center gap-[8px] flex-wrap">
                              <input
                                id={`grant-token-${item.deliverableId}`}
                                className="input mono flex-[1_1_220px] min-w-0 bg-surface"
                                type={tokenVisible ? "text" : "password"}
                                readOnly
                                autoComplete="off"
                                spellCheck={false}
                                value={grant.uploadToken}
                              />
                              <button
                                type="button"
                                className="button button-quiet button-sm"
                                onClick={() => setRevealedTokens(current => ({ ...current, [item.deliverableId]: !tokenVisible }))}
                              >
                                {tokenVisible ? "Sembunyikan" : "Tampilkan"}
                              </button>
                              <button
                                type="button"
                                className="button button-quiet button-sm"
                                onClick={() => void copyGrantField(item.deliverableId, "Token revisi", grant.uploadToken)}
                              >
                                Salin token
                              </button>
                            </div>
                          </div>
                        </div>

                        {copyFeedback[item.deliverableId] && (
                          <p className="mt-[8px] mb-0 text-done-text text-[0.78rem] font-semibold" role="status">{copyFeedback[item.deliverableId]}</p>
                        )}
                        <p className="help">
                          Teruskan URL dan token ini ke agent QA lewat jalur aman. Jangan simpan di repo, catatan publik, atau log.
                        </p>
                      </div>
                    )}

                    {versions.length > 0 && (
                      <div className="border-t border-dashed border-border pt-[10px]">
                        <div>
                          <button
                            type="button"
                            className="link-button"
                            aria-expanded={historyOpen}
                            aria-controls={`versions-${item.deliverableId}`}
                            onClick={() => setExpandedHistory(current => ({ ...current, [item.deliverableId]: !historyOpen }))}
                          >
                            {historyOpen ? "Sembunyikan riwayat versi" : "Lihat riwayat versi"} ({versions.length}
                            {olderVersions.length > 0 ? ` · ${olderVersions.length} versi lama` : ""})
                          </button>
                        </div>

                        {historyOpen && (
                          <ol className="list-none mt-[10px] mb-0 p-0 flex flex-col gap-[8px]" id={`versions-${item.deliverableId}`}>
                            {versions.map(version => {
                              const versionKey = `version:${version.versionId}`;
                              const checksum = shortChecksum(version.sha256);
                              return (
                                <li
                                  className={`flex items-center justify-between gap-[12px] flex-wrap px-[13px] py-[11px] border rounded-md ${
                                    version.isActive ? "border-brand-border bg-brand-soft" : "border-border bg-surface-subtle"
                                  }`}
                                  key={version.versionId}
                                  data-active={version.isActive ? "true" : undefined}
                                >
                                  <div className="min-w-0 flex-[1_1_220px]">
                                    <div className="flex items-center gap-[7px] flex-wrap">
                                      <span className="mono font-bold text-ink">v{version.versionNumber}</span>
                                      <span className={`artifact-badge ${version.isActive ? "artifact-badge-version" : "artifact-badge-archived"}`}>
                                        {version.isActive ? "Aktif" : "Versi lama"}
                                      </span>
                                      <span className={`artifact-badge artifact-badge-${version.documentStatus}`}>
                                        {documentStatusLabel[version.documentStatus]}
                                      </span>
                                    </div>
                                    <p className="mt-[4px] mb-0 text-[0.76rem] text-muted">
                                      {version.fileName} · {formatBytes(version.sizeBytes)} · {formatDateTime(version.readyAt)}
                                      {checksum && <> · <span className="mono">SHA-256 {checksum}</span></>}
                                    </p>
                                    {version.revisionNote && <p className="mt-[4px] mb-0 text-[0.76rem] text-muted">{version.revisionNote}</p>}
                                  </div>
                                  <div className="flex items-center gap-[8px] flex-wrap">
                                    {item.kind === "test_case" && (
                                      <Link
                                        className="button button-quiet button-sm max-[460px]:w-full"
                                        href={`/testing?source=job_version&jobId=${encodeURIComponent(job.jobId)}&deliverableId=${encodeURIComponent(item.deliverableId)}&versionId=${encodeURIComponent(version.versionId)}`}
                                      >
                                        Uji v{version.versionNumber}
                                      </Link>
                                    )}
                                    <button
                                      className="button button-quiet button-sm max-[460px]:w-full"
                                      type="button"
                                      disabled={downloading !== null}
                                      onClick={() => void downloadVersion(item, version)}
                                    >
                                      {downloading === versionKey ? "Mengunduh…" : `Unduh v${version.versionNumber}`}
                                    </button>
                                  </div>
                                </li>
                              );
                            })}
                          </ol>
                        )}
                      </div>
                    )}
                  </li>
                );
              })}
            </ul>
          )}

          {legacy && job.result && (
            <div className="flex flex-col gap-[12px]">
              <div className="pt-[14px] border-t border-border first:border-t-0 first:pt-0"><h3>Ringkasan</h3><p className="preserve-lines">{job.result.summary}</p></div>
              <div className="pt-[14px] border-t border-border first:border-t-0 first:pt-0">
                <h3>Pemeriksaan</h3>
                <ul className="list-none mt-[8px] mb-0 p-0 flex flex-col gap-[12px]">
                  {job.result.checks.map(check => (
                    <li className="flex items-start gap-[10px]" key={check.criterionIndex}>
                      <span className={`flex-none rounded-full px-[9px] py-[3px] text-[0.7rem] font-bold ${outcomeToneClass[check.outcome]}`}>{outcomeLabel[check.outcome]}</span>
                      <div>
                        <strong>{job.acceptanceCriteria[check.criterionIndex] ?? `Kriteria ${check.criterionIndex + 1}`}</strong>
                        <p className="preserve-lines">{check.note || "Tanpa catatan."}</p>
                      </div>
                    </li>
                  ))}
                </ul>
              </div>
              <div className="pt-[14px] border-t border-border first:border-t-0 first:pt-0">
                <h3>Temuan</h3>
                {job.result.findings.length === 0 ? <p>Tidak ada temuan yang dilaporkan.</p> : (
                  <ol className="list-none mt-[8px] mb-0 p-0 flex flex-col gap-[12px]">
                    {job.result.findings.map((finding, index) => (
                      <li className="border-l-[3px] border-progress-solid pl-[12px]" key={index}>
                        <strong>{finding.title}</strong>
                        <dl className="mt-[8px] mb-0 grid grid-cols-[74px_minmax(0,1fr)] gap-x-[10px] gap-y-[4px] text-[0.8rem]">
                          <dt className="text-muted font-semibold">Langkah</dt><dd className="m-0 preserve-lines">{finding.steps}</dd>
                          <dt className="text-muted font-semibold">Harapan</dt><dd className="m-0 preserve-lines">{finding.expected}</dd>
                          <dt className="text-muted font-semibold">Aktual</dt><dd className="m-0 preserve-lines">{finding.actual}</dd>
                        </dl>
                      </li>
                    ))}
                  </ol>
                )}
              </div>
            </div>
          )}

          {legacy && !job.result && <p className="empty-inline">Belum ada hasil untuk permintaan ini. Status eksekusi tidak berarti hasil QA sudah diterima.</p>}
        </section>

        <aside className="panel" aria-labelledby="request-title">
          <h2 id="request-title">Ringkasan permintaan</h2>
          {request ? (
            <dl className="m-0 grid gap-[10px]">
              <div className="grid grid-cols-[150px_minmax(0,1fr)] gap-[12px] items-start max-md:grid-cols-1 max-md:gap-[3px]"><dt className="text-muted text-[0.76rem] font-semibold">URL target</dt><dd className="m-0 text-[0.84rem] text-ink min-w-0 mono">{request.targetUrl}</dd></div>
              <div className="grid grid-cols-[150px_minmax(0,1fr)] gap-[12px] items-start max-md:grid-cols-1 max-md:gap-[3px]"><dt className="text-muted text-[0.76rem] font-semibold">Environment</dt><dd className="m-0 text-[0.84rem] text-ink min-w-0">{environmentLabel[request.environment]}</dd></div>
              <div className="grid grid-cols-[150px_minmax(0,1fr)] gap-[12px] items-start max-md:grid-cols-1 max-md:gap-[3px]"><dt className="text-muted text-[0.76rem] font-semibold">Kebutuhan akses</dt><dd className="m-0 text-[0.84rem] text-ink min-w-0">
                <span className="tag">{request.accessRequiresLogin ? "Perlu login" : "Tanpa login"}</span>
                {request.accessNotes && <p className="preserve-lines text-muted mt-[5px] mb-0 text-[0.8rem]">{request.accessNotes}</p>}
              </dd></div>
              <div className="grid grid-cols-[150px_minmax(0,1fr)] gap-[12px] items-start max-md:grid-cols-1 max-md:gap-[3px]"><dt className="text-muted text-[0.76rem] font-semibold">Cakupan</dt><dd className="m-0 text-[0.84rem] text-ink min-w-0"><ol className="m-0 pl-[18px] list-decimal flex flex-col gap-[4px] text-[0.83rem]">{request.scopeUrls.map(url => <li key={url} className="mono">{url}</li>)}</ol></dd></div>
              <div className="grid grid-cols-[150px_minmax(0,1fr)] gap-[12px] items-start max-md:grid-cols-1 max-md:gap-[3px]"><dt className="text-muted text-[0.76rem] font-semibold">Deliverable</dt><dd className="m-0 text-[0.84rem] text-ink min-w-0"><span className="tag-list">{request.deliverables.map(kind => <span className="tag" key={kind}>{deliverableCatalog[kind].label}</span>)}</span></dd></div>
              <div className="grid grid-cols-[150px_minmax(0,1fr)] gap-[12px] items-start max-md:grid-cols-1 max-md:gap-[3px]"><dt className="text-muted text-[0.76rem] font-semibold">Kriteria penerimaan</dt><dd className="m-0 text-[0.84rem] text-ink min-w-0"><ol className="m-0 pl-[18px] list-decimal flex flex-col gap-[4px] text-[0.83rem]">{request.acceptanceCriteria.map((item, index) => <li key={index}>{item}</li>)}</ol></dd></div>
              <div className="grid grid-cols-[150px_minmax(0,1fr)] gap-[12px] items-start max-md:grid-cols-1 max-md:gap-[3px]"><dt className="text-muted text-[0.76rem] font-semibold">Fokus</dt><dd className="m-0 text-[0.84rem] text-ink min-w-0 preserve-lines">{request.suggestions || "Tidak ada"}</dd></div>
              <div className="grid grid-cols-[150px_minmax(0,1fr)] gap-[12px] items-start max-md:grid-cols-1 max-md:gap-[3px]"><dt className="text-muted text-[0.76rem] font-semibold">Larangan</dt><dd className="m-0 text-[0.84rem] text-ink min-w-0 preserve-lines">{request.prohibitions || "Tidak ada"}</dd></div>
            </dl>
          ) : (
            <dl className="m-0 grid gap-[10px]">
              <div className="grid grid-cols-[150px_minmax(0,1fr)] gap-[12px] items-start max-md:grid-cols-1 max-md:gap-[3px]"><dt className="text-muted text-[0.76rem] font-semibold">Cakupan</dt><dd className="m-0 text-[0.84rem] text-ink min-w-0 preserve-lines">{job.scope}</dd></div>
              <div className="grid grid-cols-[150px_minmax(0,1fr)] gap-[12px] items-start max-md:grid-cols-1 max-md:gap-[3px]"><dt className="text-muted text-[0.76rem] font-semibold">Kriteria penerimaan</dt><dd className="m-0 text-[0.84rem] text-ink min-w-0"><ol className="m-0 pl-[18px] list-decimal flex flex-col gap-[4px] text-[0.83rem]">{job.acceptanceCriteria.map((item, index) => <li key={index}>{item}</li>)}</ol></dd></div>
            </dl>
          )}

          <div className="actions">
            {canRetry && <button type="button" className="button button-primary button-sm" onClick={() => void act("retry")} disabled={busy !== null || stale}>{busy === "retry" ? "Mencoba ulang…" : "Kirim ulang"}</button>}
            {canReconcileNow && <button type="button" className="button button-quiet button-sm" onClick={() => void act("reconcile")} disabled={busy !== null || stale}>{busy === "reconcile" ? "Memeriksa…" : "Rekonsiliasi status"}</button>}
            <button type="button" className="button button-quiet button-sm" onClick={() => void load()} disabled={busy !== null}>
              <IconRefresh size={14} />
              <span>Muat ulang</span>
            </button>
          </div>
          {leaseActive && <p className="help">Pengiriman sedang berjalan sampai {formatDateTime(job.leaseExpiresAt)}. Tunggu sebelum mencoba lagi.</p>}
          <p className="foot-note">File hanya bisa diunduh oleh pemilik akun. Tautan unduhan langsung akan gagal untuk akun lain.</p>
        </aside>
      </div>

      {!legacy && testCaseItem && (
        <LocalWorkbookGeneratorPanel
          job={job}
          deliverable={testCaseItem}
          context={context}
          initialRequirementFileId={initialReqId}
          onGenerated={() => load(true)}
        />
      )}

      {!legacy && <TestRunsPanel jobId={job.jobId} items={items} context={context} />}
    </DashboardShell>
  );
}

async function callJobAction(jobId: string, action: Action) {
  return apiRequest<JobResponse>(`/jobs/${encodeURIComponent(jobId)}/${action}`, {
    method: "POST", headers: { "Content-Type": "application/json" }, body: "{}",
  });
}
