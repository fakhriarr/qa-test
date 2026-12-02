"use client";

import Link from "next/link";
import { useEffect, useRef, useState } from "react";
import type { Job } from "@/contracts";
import type { Deliverable } from "@/contracts/requests";
import { apiRequest, downloadDeliverable, errorText, HttpError } from "@/components/api-client";
import {
  IconBolt,
  IconDocument,
  IconDownload,
  IconShield,
  IconSparkles,
  IconSpreadsheet,
  IconUpload,
} from "@/components/icons";
import type { SessionContext } from "@/components/session-gate";
import {
  PROJECT_NAME_MAX_LENGTH,
  REQUIREMENT_MAX_BYTES,
  buildGenerateWorkbookRequest,
  buildRequirementUploadForm,
  detectRequirementExtension,
  explainGeneratorError,
  explainRequirementError,
  isValidUuid,
  normalizeGeneratedWorkbookResult,
  validateRequirementUploadCandidate,
  type GeneratorProductType,
  type NormalizedGeneratedWorkbook,
  type RawGeneratedWorkbookResponse,
  type UploadedRequirementResponse,
} from "@/components/testing-generator-client";
import { formatBytes } from "@/components/ui";

function makeUuid(): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return crypto.randomUUID();
  }
  return "00000000-0000-4000-8000-000000000000";
}

export default function LocalWorkbookGeneratorPanel({
  job,
  deliverable,
  context,
  initialRequirementFileId,
  onGenerated,
}: {
  job: Job;
  deliverable: Deliverable;
  context: SessionContext;
  initialRequirementFileId?: string | null;
  onGenerated: () => void;
}) {
  const { signal, onAuthFailure } = context;

  const [productType, setProductType] = useState<GeneratorProductType | "">("");
  const [projectName, setProjectName] = useState("");

  const [pickedFile, setPickedFile] = useState<File | null>(null);
  const [fileWarning, setFileWarning] = useState("");
  const [fileError, setFileError] = useState("");
  const [uploadingReq, setUploadingReq] = useState(false);
  const [uploadedReq, setUploadedReq] = useState<UploadedRequirementResponse | null>(null);
  const [manualReqId, setManualReqId] = useState(
    isValidUuid(initialRequirementFileId) ? initialRequirementFileId : "",
  );

  const [generating, setGenerating] = useState(false);
  const [generateError, setGenerateError] = useState("");
  const [retryReady, setRetryReady] = useState(false);
  const [result, setResult] = useState<NormalizedGeneratedWorkbook | null>(null);
  const [downloading, setDownloading] = useState(false);
  const [downloadError, setDownloadError] = useState("");

  const idempotencyRef = useRef<{ signature: string; key: string } | null>(null);
  const uploadingReqRef = useRef(false);
  const generatingRef = useRef(false);

  useEffect(() => {
    if (isValidUuid(initialRequirementFileId)) {
      setManualReqId(current => current || initialRequirementFileId);
    }
  }, [initialRequirementFileId]);

  const activeRequirementFileId = uploadedReq?.fileId ?? (isValidUuid(manualReqId) ? manualReqId.trim() : "");
  const uploadedIsPdf = Boolean(uploadedReq && detectRequirementExtension(uploadedReq.fileName) === "pdf");
  const deliverableIsReady = deliverable.status === "ready";

  function resetGenerateRetry() {
    idempotencyRef.current = null;
    setRetryReady(false);
    setGenerateError("");
  }

  function handleSelectRequirementFile(file: File | null) {
    setFileError("");
    setFileWarning("");
    if (!file) {
      setPickedFile(null);
      return;
    }
    const checked = validateRequirementUploadCandidate({
      name: file.name,
      size: file.size,
      type: file.type,
    });
    if (!checked.ok) {
      setPickedFile(null);
      setFileError(checked.message);
      return;
    }
    setPickedFile(file);
    if (checked.warning) setFileWarning(checked.warning);
  }

  async function handleUploadRequirement() {
    if (!pickedFile || uploadingReqRef.current || uploadingReq) return;
    uploadingReqRef.current = true;
    setUploadingReq(true);
    setFileError("");
    try {
      const form = buildRequirementUploadForm(pickedFile);
      const uploaded = await apiRequest<UploadedRequirementResponse>("/requirements", {
        method: "POST",
        body: form,
        signal,
      });
      setUploadedReq(uploaded);
      setManualReqId(uploaded.fileId);
      setPickedFile(null);
      resetGenerateRetry();
    } catch (caught) {
      if (signal.aborted || onAuthFailure(caught)) return;
      setFileError(explainRequirementError(caught, errorText(caught)));
    } finally {
      uploadingReqRef.current = false;
      setUploadingReq(false);
    }
  }

  function clearAttachedRequirement() {
    setUploadedReq(null);
    setManualReqId("");
    setPickedFile(null);
    setFileWarning("");
    setFileError("");
    resetGenerateRetry();
  }

  async function handleGenerate() {
    if (!productType || generatingRef.current || generating) return;
    const trimmedManual = manualReqId.trim();
    if (!uploadedReq && trimmedManual && !isValidUuid(trimmedManual)) {
      setGenerateError("requirementFileId harus berupa UUID yang valid (hasil dari POST /api/v1/requirements).");
      return;
    }

    const payload = {
      jobId: job.jobId,
      deliverableId: deliverable.deliverableId,
      productType,
      ...(projectName.trim() ? { projectName: projectName.trim().slice(0, PROJECT_NAME_MAX_LENGTH) } : {}),
      ...(activeRequirementFileId ? { requirementFileId: activeRequirementFileId } : {}),
    };
    const signature = JSON.stringify(payload);
    const key = idempotencyRef.current?.signature === signature
      ? idempotencyRef.current.key
      : makeUuid();
    idempotencyRef.current = { signature, key };

    generatingRef.current = true;
    setGenerating(true);
    setGenerateError("");
    setDownloadError("");
    try {
      const req = buildGenerateWorkbookRequest(payload, key);
      const raw = await apiRequest<RawGeneratedWorkbookResponse>(req.path, {
        method: req.method,
        headers: req.headers,
        body: req.body,
        signal,
      });
      const normalized = normalizeGeneratedWorkbookResult(raw);
      idempotencyRef.current = null;
      setRetryReady(false);
      setResult(normalized);
      onGenerated();
    } catch (caught) {
      if (signal.aborted || onAuthFailure(caught)) return;
      const friendly = explainGeneratorError(caught, errorText(caught));
      if (caught instanceof HttpError && caught.status >= 400 && caught.status < 500 && caught.status !== 409) {
        idempotencyRef.current = null;
        setRetryReady(false);
        setGenerateError(friendly);
      } else {
        setRetryReady(true);
        setGenerateError(`${friendly} Kamu dapat mencoba ulang dengan Idempotency-Key yang sama tanpa membuat versi ganda.`);
      }
    } finally {
      generatingRef.current = false;
      setGenerating(false);
    }
  }

  async function handleDownloadGenerated() {
    if (!result?.downloadUrl || downloading) return;
    setDownloading(true);
    setDownloadError("");
    try {
      await downloadDeliverable(
        result.downloadUrl,
        result.fileName ?? `test_case_generated_${job.jobId.slice(0, 8)}.xlsx`,
        signal,
      );
    } catch (caught) {
      if (!signal.aborted && !onAuthFailure(caught)) setDownloadError(errorText(caught));
    } finally {
      setDownloading(false);
    }
  }

  const canGenerate = Boolean(productType && !generating && !uploadingReq);

  return (
    <section className="panel generator-panel" aria-labelledby="local-generator-title">
      <div className="panel-head">
        <div>
          <p className="eyebrow">GENERATOR WORKBOOK LOKAL</p>
          <div className="run-row-title">
            <IconSpreadsheet size={18} />
            <h2 id="local-generator-title">Susun Workbook Test Case XLSX (Berbasis Aturan)</h2>
          </div>
          <p className="panel-lede">
            Menyusun draf workbook <span className="mono">.xlsx</span> 15 kolom secara deterministik dari URL cakupan, kriteria, fokus, larangan, serta opsional teks <span className="mono">.pdf</span> atau <span className="mono">.docx</span> tanpa mengakses target dan tanpa AI eksternal.
          </p>
        </div>
        <div className="flow-meta-row">
          <span className="capability-pill capability-privacy">
            <IconShield size={13} />
            <span>Rule-based lokal · AI: none</span>
          </span>
          <span className="capability-pill capability-ready">PDF &amp; DOCX lokal</span>
          <span className="capability-pill capability-pending">Butuh migrasi 013 &amp; 014 (belum diterapkan)</span>
        </div>
      </div>

      <div className="banner banner-info" role="note">
        <strong>Bukan mesin AI / LLM:</strong> Generator memetakan input tersimpan milikmu secara deterministik (akses per URL cakupan, kriteria, fokus, pernyataan dari PDF/DOCX lokal, lalu menyaring istilah larangan). Tidak ada langkah klik atau submit form; hasilnya draf yang perlu ditinjau manual. Kolom <span className="mono">TC ID</span>, <span className="mono">ACTUAL RESULT</span>, <span className="mono">STATUS</span>, <span className="mono">TEST DATE</span>, dan <span className="mono">TESTER</span> dibiarkan kosong.
      </div>

      <div className="banner banner-warn" role="note">
        <strong>Kebutuhan migrasi database (belum diterapkan ke Supabase live):</strong> Upload requirement privat membutuhkan migrasi <span className="mono">013_private_requirements.sql</span>, sedangkan pembuatan deliverable awal secara lokal tanpa dispatch webhook membutuhkan migrasi <span className="mono">014_local_initial_artifacts.sql</span>. Keduanya ada di workspace dan belum diterapkan/diverifikasi pada database live.
      </div>

      <fieldset className="field">
        <legend className="field-label">
          Jenis produk <span className="required">*</span> (wajib dipilih eksplisit, tidak ditebak otomatis)
        </legend>
        <div className="source-tabs" role="radiogroup" aria-label="Pilih jenis produk template Excel">
          <label className={`source-tab ${productType === "dashboard" ? "is-active" : ""}`}>
            <input
              type="radio"
              name="generatorProductType"
              value="dashboard"
              checked={productType === "dashboard"}
              onChange={() => {
                setProductType("dashboard");
                resetGenerateRetry();
              }}
              disabled={generating}
            />
            <span>
              <strong>Dashboard (Back Office)</strong>
              <small>Menghasilkan 1 sheet <span className="mono">Dashboard</span> dengan header 15 kolom baris 12</small>
            </span>
          </label>
          <label className={`source-tab ${productType === "landing_page" ? "is-active" : ""}`}>
            <input
              type="radio"
              name="generatorProductType"
              value="landing_page"
              checked={productType === "landing_page"}
              onChange={() => {
                setProductType("landing_page");
                resetGenerateRetry();
              }}
              disabled={generating}
            />
            <span>
              <strong>Landing Page (Single Page Website)</strong>
              <small>Menghasilkan 2 sheet: <span className="mono">Staging</span> dan <span className="mono">Production</span></small>
            </span>
          </label>
        </div>
      </fieldset>

      <div className="field">
        <label className="field-label" htmlFor="gen-project-name">Nama proyek / produk di metadata workbook (opsional)</label>
        <input
          id="gen-project-name"
          className="input"
          type="text"
          maxLength={PROJECT_NAME_MAX_LENGTH}
          value={projectName}
          onChange={event => {
            setProjectName(event.target.value);
            resetGenerateRetry();
          }}
          placeholder="Kosongkan untuk memakai hostname URL target"
          disabled={generating}
        />
      </div>

      <fieldset className="field requirement-box">
        <legend className="field-label">Dokumen Requirement Privat Opsional (PDF / DOCX lokal · maks. {formatBytes(REQUIREMENT_MAX_BYTES)})</legend>
        <div className="requirement-head">
          <div className="requirement-badges">
            <span className="capability-pill capability-ready">PDF (teks lokal) &amp; DOCX (word/document.xml)</span>
            <span className="capability-pill capability-pending">PDF scan tanpa teks ditolak (tanpa OCR)</span>
            <span className="capability-pill capability-pending">Butuh migrasi 013 (belum diterapkan)</span>
          </div>
          <p className="help">
            Diunggah ke bucket privat milikmu via <span className="mono">POST /api/v1/requirements</span> dan tidak pernah dikirim ke AI eksternal atau webhook. PDF diproses lokal khusus teks (maks. 40 halaman, 60.000 karakter, 10 detik); PDF scan/gambar tanpa teks atau terenkripsi ditolak (<span className="mono">422 REQUIREMENT_UNREADABLE</span>). Upload bersifat non-idempoten dan belum memiliki API daftar/baca/hapus.
          </p>
        </div>

        <label className="upload-dropzone" htmlFor="job-requirement-input">
          <IconUpload size={18} />
          <div>
            <strong>{pickedFile ? pickedFile.name : "Pilih dokumen .pdf atau .docx (opsional)"}</strong>
            <span>
              {pickedFile
                ? `${formatBytes(pickedFile.size)} · Siap diunggah ke POST /api/v1/requirements`
                : `Maksimal ${formatBytes(REQUIREMENT_MAX_BYTES)} · PDF berbasis teks & DOCX diproses lokal tanpa AI eksternal`}
            </span>
          </div>
          <input
            id="job-requirement-input"
            className="visually-hidden"
            type="file"
            accept=".pdf,.docx,application/pdf,application/vnd.openxmlformats-officedocument.wordprocessingml.document"
            disabled={uploadingReq || generating}
            onChange={event => handleSelectRequirementFile(event.target.files?.[0] ?? null)}
          />
        </label>

        {pickedFile && (
          <div className="requirement-selected-row">
            <span className="requirement-file-pill">
              <IconDocument size={14} />
              <span className="mono">{pickedFile.name}</span>
              <span>({formatBytes(pickedFile.size)})</span>
            </span>
            <div className="artifact-actions">
              <button
                type="button"
                className="button button-primary button-sm"
                disabled={uploadingReq || generating}
                onClick={() => void handleUploadRequirement()}
              >
                {uploadingReq ? "Mengunggah…" : "Unggah requirement privat"}
              </button>
              <button
                type="button"
                className="link-button"
                disabled={uploadingReq}
                onClick={() => handleSelectRequirementFile(null)}
              >
                Batal
              </button>
            </div>
          </div>
        )}

        {fileWarning && (
          <p className="banner banner-info requirement-gap-note" role="note">{fileWarning}</p>
        )}
        {fileError && (
          <p className="banner banner-error requirement-gap-note" role="alert">{fileError}</p>
        )}

        {uploadedReq && (
          <div className="requirement-uploaded-box" role="status">
            <div className="requirement-selected-row">
              <div>
                <div className="run-row-title">
                  <strong>Requirement terunggah (privat)</strong>
                  <span className="artifact-badge artifact-badge-version mono">{uploadedReq.processingStatus}</span>
                </div>
                <p className="help">
                  <span className="mono">{uploadedReq.fileName}</span> · {formatBytes(uploadedReq.sizeBytes)} · ID{" "}
                  <span className="mono">{uploadedReq.fileId}</span> · SHA-256{" "}
                  <span className="mono">{uploadedReq.sha256.slice(0, 12)}…</span>
                </p>
              </div>
              <button type="button" className="link-button" disabled={generating} onClick={clearAttachedRequirement}>
                Lepas requirement
              </button>
            </div>
            {uploadedIsPdf && (
              <p className="help">
                PDF akan diekstrak lokal khusus teks (maks. 40 halaman / 60.000 karakter / 10 dtk). PDF hasil scan tanpa teks atau terenkripsi akan ditolak dengan <span className="mono">422 REQUIREMENT_UNREADABLE</span>.
              </p>
            )}
          </div>
        )}

        {!uploadedReq && (
          <div className="field generator-req-id-field">
            <label className="field-label" htmlFor="gen-req-id">Atau tempel requirementFileId (UUID, opsional)</label>
            <div className="inline-row">
              <input
                id="gen-req-id"
                className="input mono"
                type="text"
                value={manualReqId}
                onChange={event => {
                  setManualReqId(event.target.value);
                  resetGenerateRetry();
                }}
                placeholder="UUID dari hasil unggah POST /api/v1/requirements"
                disabled={generating}
              />
              {manualReqId && (
                <button type="button" className="button button-quiet button-sm" disabled={generating} onClick={clearAttachedRequirement}>
                  Bersihkan
                </button>
              )}
            </div>
          </div>
        )}
      </fieldset>

      {generateError && (
        <div className="banner banner-error" role="alert">
          <p>{generateError}</p>
          {retryReady && (
            <button
              type="button"
              className="button button-quiet button-sm"
              disabled={generating || !productType}
              onClick={() => void handleGenerate()}
            >
              {generating ? "Mengulang…" : "Coba ulang dengan Idempotency-Key sama"}
            </button>
          )}
        </div>
      )}

      {result && (
        <div className="grant-box generator-result-box" role="status">
          <div className="grant-head">
            <div>
              <div className="run-row-title">
                <strong>Workbook Test Case XLSX tersimpan ({result.mode === "new_version" ? "Versi baru Draft" : "Deliverable awal Draft"})</strong>
                {result.versionNumber !== null && (
                  <span className="artifact-badge artifact-badge-version mono">v{result.versionNumber}</span>
                )}
                {result.replay && (
                  <span className="artifact-badge artifact-badge-archived">Replay idempoten</span>
                )}
              </div>
              <p className="grant-meta">
                {result.fileName ?? "Workbook XLSX"}
                {result.sizeBytes !== null && <> · {formatBytes(result.sizeBytes)}</>}
                {result.sha256 && <> · SHA-256 <span className="mono">{result.sha256.slice(0, 12)}…</span></>}
              </p>
              {result.generation && (
                <div className="run-counts">
                  <span className="count-pill count-total">Mesin: {result.generation.engine}</span>
                  <span className="count-pill count-total">AI: {result.generation.aiProvider}</span>
                  <span className="count-pill count-passed">{result.generation.caseCount} case draf</span>
                  {result.generation.excludedByProhibitions > 0 && (
                    <span className="count-pill count-blocked">{result.generation.excludedByProhibitions} disaring larangan</span>
                  )}
                  {result.generation.requirement.used && (
                    <span className="count-pill count-passed">
                      {result.generation.requirement.format.toUpperCase()}: {result.generation.requirement.statements} pernyataan
                    </span>
                  )}
                </div>
              )}
              {result.generation && result.generation.notes.length > 0 && (
                <ul className="generator-notes">
                  {result.generation.notes.map((line, index) => <li key={index}>{line}</li>)}
                </ul>
              )}
            </div>
            <div className="artifact-actions">
              {result.downloadUrl && (
                <button
                  type="button"
                  className="button button-primary button-sm"
                  disabled={downloading}
                  onClick={() => void handleDownloadGenerated()}
                >
                  <IconDownload size={14} />
                  <span>{downloading ? "Mengunduh…" : "Unduh XLSX"}</span>
                </button>
              )}
              {result.versionId && (
                <Link
                  className="button button-quiet button-sm"
                  href={`/testing?source=job_version&jobId=${encodeURIComponent(job.jobId)}&deliverableId=${encodeURIComponent(deliverable.deliverableId)}&versionId=${encodeURIComponent(result.versionId)}`}
                >
                  <IconBolt size={14} />
                  <span>Pratinjau &amp; Uji di Automation</span>
                </Link>
              )}
            </div>
          </div>
          {downloadError && <p className="error-text" role="alert">{downloadError}</p>}
        </div>
      )}

      <div className="runner-submit-bar">
        <p className="help">
          {deliverableIsReady
            ? "Deliverable Test Case sudah memiliki versi sebelumnya; generator akan menyimpan versi Draft baru secara idempoten tanpa mengubah versi lama."
            : "Deliverable Test Case belum terisi; generator kini memiliki jalur lokal langsung tanpa dispatch webhook (memerlukan migrasi 014 pada database) dan tetap idempoten per Idempotency-Key."}
        </p>
        <button
          type="button"
          className="button button-primary"
          disabled={!canGenerate}
          onClick={() => void handleGenerate()}
        >
          <IconSparkles size={15} />
          <span>{generating ? "Menyusun workbook XLSX…" : "Generate Workbook XLSX (Lokal)"}</span>
        </button>
      </div>
    </section>
  );
}
