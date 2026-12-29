"use client";

import { useEffect, useRef, useState, type FormEvent } from "react";
import { IconUpload } from "@/components/icons";
import { SegmentedControl } from "@/components/affect/segmented-control";
import { Checkbox } from "@/components/affect/checkbox";
import { Select } from "@/components/affect/select";
import { Button } from "@/components/affect/button";
import { TextField } from "@/components/affect/text-field";
import { Card } from "@/components/affect/card";
import { apiRequest, downloadDeliverable, errorText, HttpError } from "@/components/api-client";
import DashboardShell from "@/components/dashboard-shell";
import type { SessionContext } from "@/components/session-gate";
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
const messageClass = "rounded-md border border-border bg-surface-subtle p-3 text-[13px] text-ink-secondary";
const errorClass = "text-[13px] text-danger-text [overflow-wrap:anywhere]";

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
    <DashboardShell active="review" userEmail={user.email} onLogout={onLogout}>
      <section className="page-header" aria-labelledby="review-title">
        <div className="page-header-copy">
          <h1 id="review-title">Review Test Case</h1>
        </div>
      </section>

      <div className="grid min-w-0 gap-5 xl:grid-cols-[minmax(0,2fr)_minmax(0,3fr)]">
        <form className="min-w-0 self-start" onSubmit={review} aria-labelledby="review-source-heading"><Card className="panel p-4 sm:p-6">
          <h2 id="review-source-heading" className="mb-4 text-[14px] font-medium">Sumber dan halaman target</h2>
          <div className="field">
            <span id="review-source-label" className="field-label">Sumber workbook</span>
            <SegmentedControl<"upload" | "dashboard">
              aria-labelledby="review-source-label"
              fullWidth
              options={[
                { value: "upload", label: "Unggah XLSX" },
                { value: "dashboard", label: "Versi dashboard" },
              ]}
              value={sourceKind}
              onChange={kind => {
                clearReview();
                setFile(null);
                setVersionId("");
                setCatalogError("");
                setSourceKind(kind);
              }}
            />
          </div>

          {sourceKind === "upload" ? (
            <div className="field">
              <label className="field-label" htmlFor="review-file">Workbook XLSX</label>
              <label className="upload-dropzone" htmlFor="review-file">
                <IconUpload size={18} />
                <span>
                  <strong>{file?.name ?? "Pilih file .xlsx"}</strong>
                  <span id="review-file-help">Maksimal 3 MiB.</span>
                </span>
                <input
                  id="review-file"
                  className="visually-hidden"
                  type="file"
                  accept=".xlsx"
                  required
                  aria-describedby="review-file-help"
                  onChange={event => {
                    clearReview();
                    const selected = event.currentTarget.files?.[0] ?? null;
                    if (selected && (!isXlsxFileName(selected.name) || !selected.size || selected.size > TESTING_XLSX_MAX_BYTES)) {
                      event.currentTarget.value = "";
                      setFile(null);
                      setError("Pilih file XLSX yang tidak kosong dengan ukuran maksimal 3 MiB.");
                      return;
                    }
                    setFile(selected);
                  }}
                />
              </label>
            </div>
          ) : (
            <div className="field">
              <label className="field-label" htmlFor="review-version">Versi workbook dashboard</label>
              <Select
                id="review-version"
                required
                placeholder="Pilih versi XLSX"
                disabled={!catalog?.length}
                value={versionId}
                onChange={value => {
                  clearReview();
                  setVersionId(value);
                }}
                options={(catalog ?? []).map(item => ({ value: item.versionId, label: `${item.fileName} · v${item.versionNumber} · ${item.documentStatus === "draft" ? "Draft" : "Final"} · ${formatDateTime(item.readyAt)} · ${item.targetUrl}` }))}
              />
              {catalogError ? (
                <div className="mt-2">
                  <p role="alert" className={errorClass}>{catalogError}</p>
                  <Button type="button" variant="secondary" size="lg" className="mt-2" onClick={() => {
                    setCatalogError("");
                    setCatalogAttempt(value => value + 1);
                  }}>Muat ulang versi</Button>
                </div>
              ) : !catalog ? <p role="status" className="mt-2 text-[13px]">Memuat versi dashboard…</p>
                : !catalog.length && <p role="status" className="mt-2 text-[13px]">Belum ada versi XLSX. Gunakan opsi unggah.</p>}
            </div>
          )}

          <div className="field">
            <label className="field-label" htmlFor="review-url">URL halaman target</label>
            <TextField id="review-url" type="url" value={target} required maxLength={512}
              autoComplete="off" aria-describedby="review-url-help" onChange={event => {
                clearReview();
                setTarget(event.target.value);
                setAuthorized(false);
              }} />
            <p id="review-url-help" className="mt-2 text-[13px] text-muted">Gunakan halaman HTTPS publik tanpa login, query, atau fragmen.</p>
          </div>

          <Checkbox className="mb-4" label="Saya berizin membaca halaman ini." required checked={authorized} onChange={event => {
              clearReview();
              setAuthorized(event.target.checked);
            }} />
          <Button size="lg" className="w-full sm:w-auto" type="submit" disabled={!source || !target.trim() || !authorized || busy !== null}>
            {busy === "review" ? "Menganalisis…" : "Jalankan review"}
          </Button>
          {busy !== "export" && error && !result && <p role="alert" className={`mt-3 ${errorClass}`}>{error}</p>}
        </Card></form>

        <Card as="section" className="panel min-w-0 self-start p-4 sm:p-6" aria-labelledby="review-results-heading" aria-busy={busy === "review"}>
          <div className="mb-3 flex flex-wrap items-center gap-2">
            <h2 id="review-results-heading" className="text-[14px] font-medium">Hasil review</h2>
            <StatusChip tone="info">Aturan lokal</StatusChip>
          </div>
          <p className="mb-4 text-[13px] text-muted">Analisis membandingkan tautan dan input yang terbaca dari HTML dengan test case di workbook. Manual QA belum dijalankan.</p>
          {busy === "review" && <p role="status" className={messageClass}>Membaca workbook dan halaman target…</p>}
          {!result && !busy && <p className={messageClass}>Lengkapi sumber workbook dan URL untuk melihat usulan.</p>}
          {result && (
            <div className="space-y-4 [overflow-wrap:anywhere]">
              <p role="status" className="text-[13px] text-ink-secondary">
                {result.fileName} · {result.caseCount} test case · {result.proposals.length} usulan
              </p>
              {result.status === "page_unreadable" ? (
                <p role="alert" className={messageClass}>Halaman gagal dibaca. Periksa URL dan pastikan halaman dapat dibuka tanpa login atau pengalihan.</p>
              ) : result.proposals.length === 0 && (
                <p className={messageClass}>Tidak ada usulan dari fitur yang dikenali. Batas analisis tercantum di bawah.</p>
              )}
              <div className={messageClass}>
                <h3 className="font-medium">Batas analisis</h3>
                <ul className="mt-2 list-disc space-y-1 pl-5">
                  {result.limitations.map((item, index) => <li key={index}>{item}</li>)}
                </ul>
              </div>

              {result.proposals.length > 0 && (
                <fieldset className="min-w-0 space-y-3" disabled={expired || busy === "export"}>
                  <legend className="field-label">Pilih usulan untuk draft</legend>
                  {result.proposals.map(proposal => (
                    <article key={proposal.id} className="rounded-md border border-border p-3 sm:p-4">
                      <Checkbox className="mb-[10px]" label={<strong className="font-medium">{proposal.title}</strong>} checked={approvedIds.includes(proposal.id)}
                          onChange={event => {
                            const checked = event.target.checked;
                            setDownloaded(false);
                            setApprovedIds(ids => checked ? [...ids, proposal.id] : ids.filter(id => id !== proposal.id));
                          }} />
                      <dl className="space-y-2 text-[13px]">
                        {[
                          ["Bukti", proposal.evidence],
                          ["Alasan", proposal.reason],
                          ["Langkah", proposal.steps],
                          ["Expected result", proposal.expected],
                        ].map(([label, value]) => (
                          <div key={label}>
                            <dt className="font-medium">{label}</dt>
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
                    : <p className="text-[13px] text-muted">Unduhan tersedia hingga {formatDateTime(result.expiresAt)}.</p>}
                  <div className="flex flex-wrap items-center gap-3">
                    <Button variant="secondary" size="lg" className="w-full sm:w-auto" type="button"
                      disabled={expired || !approvedIds.length || busy !== null} onClick={exportDraft}>
                      {busy === "export" ? "Menyiapkan draft…" : "Unduh draft XLSX"}
                    </Button>
                    <span aria-live="polite" className="text-[13px] text-muted">{approvedIds.length} dipilih</span>
                  </div>
                  {downloaded && <p role="status" className="text-[13px] text-done-text">Unduhan draft dimulai.</p>}
                </div>
              )}
              {error && <p role="alert" className={errorClass}>{error}</p>}
            </div>
          )}
        </Card>
      </div>
    </DashboardShell>
  );
}
