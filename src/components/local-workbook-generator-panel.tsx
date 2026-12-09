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
  onGenerated: () => Promise<void> | void;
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
      await onGenerated();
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
    <section id="local-generator" className="panel mt-[18px] border-brand-border" aria-labelledby="local-generator-title">
      <div className="panel-head">
        <div>
          <p className="eyebrow">GENERATOR WORKBOOK LOKAL</p>
          <div className="flex items-center gap-[7px] flex-wrap">
            <IconSpreadsheet size={18} />
            <h2 id="local-generator-title">Susun Workbook Test Case XLSX (Berbasis Aturan)</h2>
          </div>
          <p className="panel-lede">
            Menyusun draf workbook <span className="mono">.xlsx</span> 15 kolom secara deterministik dari URL cakupan, kriteria, fokus, larangan, serta opsional teks <span className="mono">.pdf</span> atau <span className="mono">.docx</span> tanpa mengakses target dan tanpa AI eksternal.
          </p>
        </div>
        <div className="flex flex-wrap gap-[6px]">
          <span className="inline-flex items-center gap-[5px] max-w-full px-[9px] py-[4px] rounded-full text-[0.72rem] font-semibold leading-[1.3] [overflow-wrap:anywhere] border bg-info-soft text-info-text border-info-border">
            <IconShield size={13} />
            <span>Rule-based lokal · AI: none</span>
          </span>
          <span className="inline-flex items-center gap-[5px] max-w-full px-[9px] py-[4px] rounded-full text-[0.72rem] font-semibold leading-[1.3] [overflow-wrap:anywhere] border bg-done-soft text-done-text border-done-border">PDF &amp; DOCX lokal</span>
          <span className="inline-flex items-center gap-[5px] max-w-full px-[9px] py-[4px] rounded-full text-[0.72rem] font-semibold leading-[1.3] [overflow-wrap:anywhere] border bg-warn-soft text-warn-text border-warn-border">Draf perlu tinjauan manual</span>
        </div>
      </div>

      <div className="banner banner-info" role="note">
        <strong>Bukan mesin AI / LLM:</strong> Generator memetakan input tersimpan milikmu secara deterministik (akses per URL cakupan, kriteria, fokus, pernyataan dari PDF/DOCX lokal, lalu menyaring istilah larangan). Tidak ada langkah klik atau submit form; hasilnya draf yang perlu ditinjau manual. Kolom <span className="mono">TC ID</span>, <span className="mono">ACTUAL RESULT</span>, <span className="mono">STATUS</span>, <span className="mono">TEST DATE</span>, dan <span className="mono">TESTER</span> dibiarkan kosong.
      </div>

      <fieldset className="field">
        <legend className="field-label">
          Jenis produk <span className="required">*</span> (wajib dipilih eksplisit, tidak ditebak otomatis)
        </legend>
        <div className="grid grid-cols-2 gap-[10px] max-md:grid-cols-1" role="radiogroup" aria-label="Pilih jenis produk template Excel">
          <label
            className={`flex items-start gap-[10px] px-[14px] py-[13px] border rounded-[12px] transition-[border-color,background-color] duration-150 hover:border-brand focus-within:border-brand focus-within:shadow-[0_0_0_3px_rgba(21,95,214,0.14)] ${
              productType === "dashboard"
                ? "border-brand bg-brand-soft shadow-[inset_0_0_0_1px_var(--color-brand)]"
                : "border-border-strong bg-surface"
            }`}
          >
            <input
              className="flex-none w-[16px] h-[16px] mt-[2px] mb-0 accent-brand"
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
            <span className="flex flex-col gap-[3px] min-w-0">
              <strong className="text-[0.85rem] text-ink">Dashboard (Back Office)</strong>
              <small className="text-[0.75rem] text-muted leading-[1.4]">Menghasilkan 1 sheet <span className="mono">Dashboard</span> dengan header 15 kolom baris 12</small>
            </span>
          </label>
          <label
            className={`flex items-start gap-[10px] px-[14px] py-[13px] border rounded-[12px] transition-[border-color,background-color] duration-150 hover:border-brand focus-within:border-brand focus-within:shadow-[0_0_0_3px_rgba(21,95,214,0.14)] ${
              productType === "landing_page"
                ? "border-brand bg-brand-soft shadow-[inset_0_0_0_1px_var(--color-brand)]"
                : "border-border-strong bg-surface"
            }`}
          >
            <input
              className="flex-none w-[16px] h-[16px] mt-[2px] mb-0 accent-brand"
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
            <span className="flex flex-col gap-[3px] min-w-0">
              <strong className="text-[0.85rem] text-ink">Landing Page (Single Page Website)</strong>
              <small className="text-[0.75rem] text-muted leading-[1.4]">Menghasilkan 2 sheet: <span className="mono">Staging</span> dan <span className="mono">Production</span></small>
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

      <fieldset className="field border border-border rounded-[12px] p-[16px] bg-surface-subtle [&_.field-label]:px-[4px]">
        <legend className="field-label">Dokumen Requirement Privat Opsional (PDF / DOCX lokal · maks. {formatBytes(REQUIREMENT_MAX_BYTES)})</legend>
        <div className="flex flex-col gap-[6px] mb-[12px]">
          <div className="flex flex-wrap gap-[6px]">
            <span className="inline-flex items-center gap-[5px] max-w-full px-[9px] py-[4px] rounded-full text-[0.72rem] font-semibold leading-[1.3] [overflow-wrap:anywhere] border bg-done-soft text-done-text border-done-border">PDF (teks lokal) &amp; DOCX (word/document.xml)</span>
            <span className="inline-flex items-center gap-[5px] max-w-full px-[9px] py-[4px] rounded-full text-[0.72rem] font-semibold leading-[1.3] [overflow-wrap:anywhere] border bg-warn-soft text-warn-text border-warn-border">PDF scan tanpa teks ditolak (tanpa OCR)</span>
            <span className="inline-flex items-center gap-[5px] max-w-full px-[9px] py-[4px] rounded-full text-[0.72rem] font-semibold leading-[1.3] [overflow-wrap:anywhere] border bg-info-soft text-info-text border-info-border">Penyimpanan privat per pemilik</span>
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
          <div className="flex items-center justify-between gap-[10px] flex-wrap mt-[10px]">
            <span className="inline-flex items-center gap-[7px] px-[10px] py-[5px] rounded-sm border border-brand-border bg-brand-soft text-brand text-[0.78rem] font-semibold">
              <IconDocument size={14} />
              <span className="mono">{pickedFile.name}</span>
              <span>({formatBytes(pickedFile.size)})</span>
            </span>
            <div className="flex items-center gap-[8px] flex-wrap">
              <button
                type="button"
                className="button button-primary button-sm max-[460px]:w-full"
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
          <p className="banner banner-info mt-[12px] mb-0 text-[0.78rem]" role="note">{fileWarning}</p>
        )}
        {fileError && (
          <p className="banner banner-error mt-[12px] mb-0 text-[0.78rem]" role="alert">{fileError}</p>
        )}

        {uploadedReq && (
          <div className="mt-[12px] px-[14px] py-[12px] border border-done-border rounded-md bg-[#f5fcfb]" role="status">
            <div className="flex items-center justify-between gap-[10px] flex-wrap mt-[10px]">
              <div>
                <div className="flex items-center gap-[7px] flex-wrap">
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
          <div className="field mt-[14px]">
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
        <div className="px-[16px] py-[14px] border border-brand-border rounded-[12px] bg-brand-soft mb-[16px]" role="status">
          <div className="flex items-start justify-between gap-[12px] flex-wrap">
            <div>
              <div className="flex items-center gap-[7px] flex-wrap">
                <strong>Workbook Test Case XLSX tersimpan ({result.mode === "new_version" ? "Versi baru Draft" : "Deliverable awal Draft"})</strong>
                {result.versionNumber !== null && (
                  <span className="artifact-badge artifact-badge-version mono">v{result.versionNumber}</span>
                )}
                {result.replay && (
                  <span className="artifact-badge artifact-badge-archived">Replay idempoten</span>
                )}
              </div>
              <p className="mt-[4px] mb-0 text-muted text-[0.77rem]">
                {result.fileName ?? "Workbook XLSX"}
                {result.sizeBytes !== null && <> · {formatBytes(result.sizeBytes)}</>}
                {result.sha256 && <> · SHA-256 <span className="mono">{result.sha256.slice(0, 12)}…</span></>}
              </p>
              {result.generation && (
                <div className="flex items-center gap-[6px] flex-wrap mt-[8px]">
                  <span className="inline-flex items-center px-[8px] py-[3px] rounded-full border text-[0.72rem] font-[650] tabular-nums border-pending-border bg-pending-soft text-pending-text">Mesin: {result.generation.engine}</span>
                  <span className="inline-flex items-center px-[8px] py-[3px] rounded-full border text-[0.72rem] font-[650] tabular-nums border-pending-border bg-pending-soft text-pending-text">AI: {result.generation.aiProvider}</span>
                  <span className="inline-flex items-center px-[8px] py-[3px] rounded-full border text-[0.72rem] font-[650] tabular-nums border-done-border bg-done-soft text-done-text">{result.generation.caseCount} case draf</span>
                  {result.generation.excludedByProhibitions > 0 && (
                    <span className="inline-flex items-center px-[8px] py-[3px] rounded-full border text-[0.72rem] font-[650] tabular-nums border-warn-border bg-warn-soft text-warn-text">{result.generation.excludedByProhibitions} disaring larangan</span>
                  )}
                  {result.generation.requirement.used && (
                    <span className="inline-flex items-center px-[8px] py-[3px] rounded-full border text-[0.72rem] font-[650] tabular-nums border-done-border bg-done-soft text-done-text">
                      {result.generation.requirement.format.toUpperCase()}: {result.generation.requirement.statements} pernyataan
                    </span>
                  )}
                </div>
              )}
              {result.generation && result.generation.notes.length > 0 && (
                <ul className="mt-[10px] mb-0 pl-[18px] list-disc text-[0.77rem] text-ink-secondary flex flex-col gap-[3px]">
                  {result.generation.notes.map((line, index) => <li key={index}>{line}</li>)}
                </ul>
              )}
            </div>
            <div className="flex items-center gap-[8px] flex-wrap">
              {result.downloadUrl && (
                <button
                  type="button"
                  className="button button-download button-sm max-[460px]:w-full"
                  disabled={downloading}
                  onClick={() => void handleDownloadGenerated()}
                >
                  <IconDownload size={14} />
                  <span>{downloading ? "Mengunduh…" : "Unduh XLSX"}</span>
                </button>
              )}
              {result.versionId && (
                <Link
                  className="button button-quiet button-sm max-[460px]:w-full"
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

      <div className="flex items-center justify-between gap-[14px] flex-wrap pt-[14px] border-t border-border">
        <p className="help m-0 flex-[1_1_240px]">
          {deliverableIsReady
            ? "Deliverable Test Case sudah memiliki versi sebelumnya; generator akan menyimpan versi Draft baru secara idempoten tanpa mengubah versi lama."
            : "Deliverable Test Case belum terisi; generator menyusun deliverable awal lewat jalur lokal langsung tanpa dispatch webhook dan tetap idempoten per Idempotency-Key."}
        </p>
        <button
          type="button"
          className="button button-primary max-[460px]:w-full"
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
