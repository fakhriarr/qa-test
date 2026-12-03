"use client";

import { useEffect, useRef, useState, type FormEvent } from "react";
import { apiRequest, downloadDeliverable, errorText, HttpError } from "@/components/api-client";
import DashboardShell from "@/components/dashboard-shell";
import type { SessionContext } from "@/components/session-gate";
import TestCaseNav from "@/components/test-case-nav";
import { isXlsxFileName, TESTING_XLSX_MAX_BYTES } from "@/components/testing-xlsx-client";
import { formatDateTime, StatusChip } from "@/components/ui";
import { API_ROOT } from "@/contracts";
import type { ExistingTestCaseVersionOption, TestingCatalogResponse } from "@/contracts/testing";
import type { WorkbookReviewResponse } from "@/contracts/testing-review";

type Source = File | ExistingTestCaseVersionOption;

function postWorkbook(source: Source, fields: Record<string, string | true | string[]>) {
  if (source instanceof File) {
    const body = new FormData();
    body.set("file", source);
    for (const [key, value] of Object.entries(fields)) {
      body.set(key, Array.isArray(value) ? JSON.stringify(value) : String(value));
    }
    return { method: "POST", body };
  }

  const { jobId, deliverableId, versionId } = source;
  return {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ sourceKind: "job_version", jobId, deliverableId, versionId, ...fields }),
  };
}

function isAllowedUrl(value: string) {
  try {
    const url = new URL(value);
    return /^https:\/\//iu.test(value) && url.protocol === "https:" && !url.port &&
      !url.username && !url.password && !/[?#]/u.test(value);
  } catch {
    return false;
  }
}

const staleReviewCodes = ["REVIEW_EXPIRED", "INVALID_REVIEW_TOKEN", "REVIEW_SOURCE_CHANGED"];
const messageClass = "rounded-md border border-border bg-surface-subtle p-3 text-sm text-ink-secondary";
const errorClass = "text-sm text-danger-text [overflow-wrap:anywhere]";

export default function TestCaseReview({ context }: { context: SessionContext }) {
  const { user, onLogout, onAuthFailure, signal } = context;
  const [sourceKind, setSourceKind] = useState<"upload" | "dashboard">("upload");
  const [file, setFile] = useState<File | null>(null);
  const [versionId, setVersionId] = useState("");
  const [catalog, setCatalog] = useState<ExistingTestCaseVersionOption[] | null>(null);
  const [catalogError, setCatalogError] = useState("");
  const [catalogAttempt, setCatalogAttempt] = useState(0);
  const [target, setTarget] = useState("");
  const [authorized, setAuthorized] = useState(false);
  const [result, setResult] = useState<WorkbookReviewResponse | null>(null);
  const [approvedIds, setApprovedIds] = useState<string[]>([]);
  const [expired, setExpired] = useState(false);
  const [busy, setBusy] = useState<"review" | "export" | null>(null);
  const [error, setError] = useState("");
  const [downloaded, setDownloaded] = useState(false);
  const activeRequest = useRef<AbortController | null>(null);
  const source = sourceKind === "upload" ? file : catalog?.find(item => item.versionId === versionId);

  useEffect(() => () => activeRequest.current?.abort(), []);

  useEffect(() => {
    if (sourceKind !== "dashboard" || catalog) return;
    const controller = new AbortController();
    const requestSignal = AbortSignal.any([controller.signal, signal]);
    apiRequest<TestingCatalogResponse>("/testing/catalog", { signal: requestSignal })
      .then(response => {
        if (!requestSignal.aborted) setCatalog(response.existingSources.filter(item => isXlsxFileName(item.fileName)));
      })
      .catch(caught => {
        if (!requestSignal.aborted && !onAuthFailure(caught)) setCatalogError(errorText(caught));
      });
    return () => controller.abort();
  }, [sourceKind, catalog, catalogAttempt, signal, onAuthFailure]);

  useEffect(() => {
    if (!result?.expiresAt) return;
    const timeout = window.setTimeout(() => {
      setExpired(true);
      setApprovedIds([]);
    }, Math.max(0, Date.parse(result.expiresAt) - Date.now()));
    return () => window.clearTimeout(timeout);
  }, [result]);

  function clearReview() {
    activeRequest.current?.abort();
    activeRequest.current = null;
    setBusy(null);
    setResult(null);
    setApprovedIds([]);
    setExpired(false);
    setError("");
    setDownloaded(false);
  }

  async function review(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!source || !authorized || activeRequest.current) return;
    clearReview();

    const targetUrl = target.trim();
    if (!isAllowedUrl(targetUrl)) {
      setError("Gunakan URL HTTPS publik dengan port standar, tanpa kredensial, query, atau fragmen.");
      return;
    }

    const controller = new AbortController();
    const requestSignal = AbortSignal.any([controller.signal, signal]);
    activeRequest.current = controller;
    setBusy("review");
    try {
      const response = await apiRequest<WorkbookReviewResponse>("/testing/reviews", {
        ...postWorkbook(source, { targetUrl, authorized: true }),
        signal: requestSignal,
      });
      if (!requestSignal.aborted) setResult(response);
    } catch (caught) {
      if (!requestSignal.aborted && !onAuthFailure(caught)) setError(errorText(caught));
    } finally {
      if (activeRequest.current === controller) {
        activeRequest.current = null;
        setBusy(null);
      }
    }
  }

  async function exportDraft() {
    if (!source || !result?.reviewToken || !result.expiresAt || !approvedIds.length || expired || activeRequest.current) return;
    if (Date.parse(result.expiresAt) <= Date.now()) {
      setExpired(true);
      setApprovedIds([]);
      return;
    }

    const controller = new AbortController();
    const requestSignal = AbortSignal.any([controller.signal, signal]);
    activeRequest.current = controller;
    setBusy("export");
    setError("");
    setDownloaded(false);
    const fileName = result.fileName.replace(/\.xlsx$/iu, "").replace(/[^\w .-]/gu, "_").slice(0, 95);
    try {
      await downloadDeliverable(`${API_ROOT}/testing/reviews/export.xlsx`, `${fileName}_review_draft.xlsx`, requestSignal,
        postWorkbook(source, { reviewToken: result.reviewToken, approvedIds }));
      if (!requestSignal.aborted) setDownloaded(true);
    } catch (caught) {
      if (requestSignal.aborted || onAuthFailure(caught)) return;
      if (caught instanceof HttpError && staleReviewCodes.includes(caught.code)) {
        setExpired(true);
        setApprovedIds([]);
      }
      setError(errorText(caught));
    } finally {
      if (activeRequest.current === controller) {
        activeRequest.current = null;
        setBusy(null);
      }
    }
  }

  return (
    <DashboardShell active="generate" userEmail={user.email} onLogout={onLogout}>
      <TestCaseNav active="review" />
      <section className="page-header" aria-labelledby="review-title">
        <div className="page-header-copy">
          <h1 id="review-title">Review Test Case</h1>
          <p>Cari skenario tambahan dari satu halaman HTTPS dan tambahkan usulan terpilih ke draft XLSX.</p>
        </div>
      </section>

      <div className="grid min-w-0 gap-5 xl:grid-cols-[minmax(0,2fr)_minmax(0,3fr)]">
        <form className="panel min-w-0 self-start p-4 sm:p-6" onSubmit={review} aria-labelledby="review-source-heading">
          <h2 id="review-source-heading" className="mb-4 text-base font-semibold">Sumber dan halaman target</h2>
          <fieldset className="field">
            <legend className="field-label">Sumber workbook</legend>
            <div className="flex flex-wrap gap-x-4">
              {(["upload", "dashboard"] as const).map(kind => (
                <label key={kind} className="inline-flex min-h-[44px] items-center gap-2 text-sm">
                  <input type="radio" name="review-source" checked={sourceKind === kind} onChange={() => {
                    clearReview();
                    setFile(null);
                    setVersionId("");
                    setCatalogError("");
                    setSourceKind(kind);
                  }} />
                  {kind === "upload" ? "Unggah XLSX" : "Versi dashboard"}
                </label>
              ))}
            </div>
          </fieldset>

          {sourceKind === "upload" ? (
            <div className="field">
              <label className="field-label" htmlFor="review-file">Workbook XLSX</label>
              <input id="review-file" className="input" type="file" accept=".xlsx" required
                aria-describedby="review-file-help" onChange={event => {
                  clearReview();
                  const selected = event.currentTarget.files?.[0] ?? null;
                  if (selected && (!isXlsxFileName(selected.name) || !selected.size || selected.size > TESTING_XLSX_MAX_BYTES)) {
                    event.currentTarget.value = "";
                    setFile(null);
                    setError("Pilih file XLSX yang tidak kosong dengan ukuran maksimal 3 MiB.");
                    return;
                  }
                  setFile(selected);
                }} />
              <p id="review-file-help" className="mt-2 text-sm text-muted">Maksimal 3 MiB.</p>
            </div>
          ) : (
            <div className="field">
              <label className="field-label" htmlFor="review-version">Versi workbook dashboard</label>
              <select className="input" id="review-version" required disabled={!catalog?.length} value={versionId}
                onChange={event => {
                  clearReview();
                  setVersionId(event.target.value);
                }}>
                <option value="">Pilih versi XLSX</option>
                {catalog?.map(item => (
                  <option key={item.versionId} value={item.versionId}>
                    {item.fileName} · v{item.versionNumber} · {item.documentStatus === "draft" ? "Draft" : "Final"} · {formatDateTime(item.readyAt)} · {item.targetUrl}
                  </option>
                ))}
              </select>
              {catalogError ? (
                <div className="mt-2">
                  <p role="alert" className={errorClass}>{catalogError}</p>
                  <button type="button" className="button button-quiet mt-2" onClick={() => {
                    setCatalogError("");
                    setCatalogAttempt(value => value + 1);
                  }}>Muat ulang versi</button>
                </div>
              ) : !catalog ? <p role="status" className="mt-2 text-sm">Memuat versi dashboard…</p>
                : !catalog.length && <p role="status" className="mt-2 text-sm">Belum ada versi XLSX. Gunakan opsi unggah.</p>}
            </div>
          )}

          <div className="field">
            <label className="field-label" htmlFor="review-url">URL halaman target</label>
            <input className="input" id="review-url" type="url" value={target} required maxLength={512}
              autoComplete="off" aria-describedby="review-url-help" onChange={event => {
                clearReview();
                setTarget(event.target.value);
                setAuthorized(false);
              }} />
            <p id="review-url-help" className="mt-2 text-sm text-muted">Gunakan halaman HTTPS publik tanpa login, query, atau fragmen.</p>
          </div>

          <label className="mb-4 flex min-h-[44px] items-center gap-3 text-sm">
            <input type="checkbox" required checked={authorized} onChange={event => {
              clearReview();
              setAuthorized(event.target.checked);
            }} />
            Saya berizin membaca halaman ini.
          </label>
          <button className="button button-primary w-full sm:w-auto" type="submit" disabled={!source || !target.trim() || !authorized || busy !== null}>
            {busy === "review" ? "Menganalisis…" : "Jalankan review"}
          </button>
          {busy !== "export" && error && !result && <p role="alert" className={`mt-3 ${errorClass}`}>{error}</p>}
        </form>

        <section className="panel min-w-0 self-start p-4 sm:p-6" aria-labelledby="review-results-heading" aria-busy={busy === "review"}>
          <div className="mb-3 flex flex-wrap items-center gap-2">
            <h2 id="review-results-heading" className="text-base font-semibold">Hasil review</h2>
            <StatusChip tone="info">Aturan lokal</StatusChip>
          </div>
          <p className="mb-4 text-sm text-muted">Analisis membandingkan tautan dan input yang terbaca dari HTML dengan test case di workbook. Manual QA belum dijalankan.</p>
          {busy === "review" && <p role="status" className={messageClass}>Membaca workbook dan halaman target…</p>}
          {!result && !busy && <p className={messageClass}>Lengkapi sumber workbook dan URL untuk melihat usulan.</p>}
          {result && (
            <div className="space-y-4 [overflow-wrap:anywhere]">
              <p role="status" className="text-sm text-ink-secondary">
                {result.fileName} · {result.caseCount} test case · {result.proposals.length} usulan
              </p>
              {result.status === "page_unreadable" ? (
                <p role="alert" className={messageClass}>Halaman gagal dibaca. Periksa URL dan pastikan halaman dapat dibuka tanpa login atau pengalihan.</p>
              ) : result.proposals.length === 0 && (
                <p className={messageClass}>Tidak ada usulan dari fitur yang dikenali. Batas analisis tercantum di bawah.</p>
              )}
              <div className={messageClass}>
                <h3 className="font-semibold">Batas analisis</h3>
                <ul className="mt-2 list-disc space-y-1 pl-5">
                  {result.limitations.map((item, index) => <li key={index}>{item}</li>)}
                </ul>
              </div>

              {result.proposals.length > 0 && (
                <fieldset className="min-w-0 space-y-3" disabled={expired || busy === "export"}>
                  <legend className="field-label">Pilih usulan untuk draft</legend>
                  {result.proposals.map(proposal => (
                    <article key={proposal.id} className="rounded-md border border-border p-3 sm:p-4">
                      <label className="flex min-h-[44px] items-center gap-3 text-sm font-semibold">
                        <input type="checkbox" className="shrink-0" checked={approvedIds.includes(proposal.id)}
                          onChange={event => {
                            const checked = event.target.checked;
                            setDownloaded(false);
                            setApprovedIds(ids => checked ? [...ids, proposal.id] : ids.filter(id => id !== proposal.id));
                          }} />
                        {proposal.title}
                      </label>
                      <dl className="space-y-2 text-sm">
                        {[
                          ["Bukti", proposal.evidence],
                          ["Alasan", proposal.reason],
                          ["Langkah", proposal.steps],
                          ["Expected result", proposal.expected],
                        ].map(([label, value]) => (
                          <div key={label}>
                            <dt className="font-semibold">{label}</dt>
                            <dd className="whitespace-pre-wrap text-ink-secondary">{value}</dd>
                          </div>
                        ))}
                      </dl>
                    </article>
                  ))}
                </fieldset>
              )}

              {result.reviewToken && (
                <div className="space-y-3 border-t border-border pt-4">
                  {expired ? <p role="alert" className={messageClass}>Draft dari review ini tidak bisa diunduh. Jalankan review lagi dan pilih ulang usulannya.</p>
                    : <p className="text-sm text-muted">Unduhan tersedia hingga {formatDateTime(result.expiresAt)}.</p>}
                  <div className="flex flex-wrap items-center gap-3">
                    <button className="button button-primary w-full sm:w-auto" type="button"
                      disabled={expired || !approvedIds.length || busy !== null} onClick={exportDraft}>
                      {busy === "export" ? "Menyiapkan draft…" : "Unduh draft XLSX"}
                    </button>
                    <span aria-live="polite" className="text-sm text-muted">{approvedIds.length} dipilih</span>
                  </div>
                  {downloaded && <p role="status" className="text-sm text-done-text">Unduhan draft dimulai.</p>}
                </div>
              )}
              {error && <p role="alert" className={errorClass}>{error}</p>}
            </div>
          )}
        </section>
      </div>
    </DashboardShell>
  );
}
