"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { TestRunStatus } from "@/contracts/test-runs";
import {
  SYNTHETIC_ENVIRONMENT_ID,
  TESTING_CSV_MAX_BYTES,
  type BugReportDraft,
  type CaseTranslationStatus,
  type CheckTestingEnvironmentResponse,
  type CsvValidationError,
  type DeleteTestingEnvironmentResponse,
  type ExistingTestCaseVersionOption,
  type RegisteredTestEnvironment,
  type TestingCatalogResponse,
  type TestingCsvPreviewResponse,
  type TestingEnvironmentConnectionCheck,
  type TestingEnvironmentId,
  type TestingPreviewCase,
  type TestingRun,
  type TestingSourceKind,
  type UpdateTestingEnvironmentResponse,
} from "@/contracts/testing";
import { apiRequest, downloadDeliverable, errorText, HttpError } from "@/components/api-client";
import type { SessionContext } from "@/components/session-gate";
import TestingEnvironmentsCard from "@/components/testing-environments-card";
import {
  checkEnvironmentRequest,
  createEnvironmentRequest,
  deleteEnvironmentRequest,
  parseCreateEnvironmentForm,
  parseUpdateEnvironmentForm,
  updateEnvironmentRequest,
  type EnvironmentFormValues,
} from "@/components/testing-environment-form";
import { StatusChip, formatBytes, formatDateTime, shortId, type Tone } from "@/components/ui";

const runStatusLabel: Record<TestRunStatus, string> = {
  created: "Dibuat",
  running: "Berjalan",
  completed: "Selesai",
  failed: "Gagal",
};

const runStatusTone: Record<TestRunStatus, Tone> = {
  created: "neutral",
  running: "active",
  completed: "done",
  failed: "problem",
};

const translationLabel: Record<CaseTranslationStatus, string> = {
  translated: "Diterjemahkan · Skenario tetap",
  mapped_legacy: "Terpetakan · Skenario tetap",
  blocked: "Terblokir",
};

const SYNTHETIC_SAMPLE_CSV = [
  "Case ID,Module,Title,Steps,Expected Result,Priority",
  "TC-FIX-01,Pricing,Buka halaman harga dan cek paket,\"Buka halaman /pricing lalu periksa daftar paket\",\"Tampil teks \"\"Bandingkan Paket\"\"\",High",
  "TC-FIX-02,Home,Klik tombol Mulai Sekarang di beranda,\"Buka halaman /home lalu klik tombol Mulai Sekarang\",\"Tampil teks \"\"Panduan Memulai\"\"\",High",
  "TC-FIX-03,Cart,Cek pesan keranjang kosong (sampel gagal),\"Buka halaman /cart dan periksa pesan kosong\",\"Tampil teks \"\"Keranjang belanja kosong\"\"\",Medium",
  "TC-FIX-04,Payment,Uji pembayaran gateway eksternal (terblokir),\"Buka halaman pembayaran OAuth pihak ketiga dan bayar kartu kredit\",\"Transaksi pembayaran selesai\",Low",
].join("\n");

function testedExportFileName(sourceFileName: string, runId: string): string {
  const base = sourceFileName.replace(/\.csv$/iu, "").replace(/[^A-Za-z0-9._-]+/gu, "_") || "testing";
  return `${base}_tested_${shortId(runId)}.csv`;
}

type EnvironmentsResponse = {
  selectedEnvironmentId: TestingEnvironmentId;
  environments: RegisteredTestEnvironment[];
};
type CreateEnvironmentResponse = EnvironmentsResponse & {
  environment: RegisteredTestEnvironment;
  replay: boolean;
};
type RunsResponse = { runs: TestingRun[] };
type BugDraftsResponse = { bugDrafts: BugReportDraft[] };
type CreateRunResponse = { run: TestingRun; replay: boolean };

function makeUuid(): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return crypto.randomUUID();
  }
  return "00000000-0000-4000-8000-000000000000";
}

function safeApiPath(candidate: string | null | undefined, fallback: string): string {
  if (candidate && candidate.startsWith("/api/v1/") && !candidate.startsWith("//")) return candidate;
  return fallback;
}

function optionKey(item: ExistingTestCaseVersionOption): string {
  return `${item.jobId}:${item.deliverableId}:${item.versionId}`;
}

function extractCsvErrors(details: unknown): CsvValidationError[] {
  if (!details || typeof details !== "object") return [];
  const list = (details as { errors?: unknown }).errors;
  if (!Array.isArray(list)) return [];
  return list.filter((entry): entry is CsvValidationError =>
    Boolean(entry) && typeof entry === "object" &&
    typeof (entry as CsvValidationError).row === "number" &&
    typeof (entry as CsvValidationError).column === "number" &&
    typeof (entry as CsvValidationError).message === "string",
  );
}

export default function TestingWorkspace({ context }: { context: SessionContext }) {
  const router = useRouter();
  const { user, signal, onAuthFailure, onLogout } = context;

  const [catalog, setCatalog] = useState<TestingCatalogResponse | null>(null);
  const [environments, setEnvironments] = useState<RegisteredTestEnvironment[]>([]);
  const [runs, setRuns] = useState<TestingRun[]>([]);
  const [bugDrafts, setBugDrafts] = useState<BugReportDraft[]>([]);
  const [loadState, setLoadState] = useState<"loading" | "ready" | "error">("loading");
  const [loadError, setLoadError] = useState("");

  const [sourceKind, setSourceKind] = useState<TestingSourceKind>("uploaded_csv");
  const [environmentId, setEnvironmentId] = useState<TestingEnvironmentId>(SYNTHETIC_ENVIRONMENT_ID);
  const [selectedFile, setSelectedFile] = useState<File | null>(null);
  const [selectedExistingKey, setSelectedExistingKey] = useState<string>("");
  const [note, setNote] = useState("");
  const [showCasesPreview, setShowCasesPreview] = useState(false);

  const [creatingEnv, setCreatingEnv] = useState(false);
  const [updatingEnv, setUpdatingEnv] = useState(false);
  const [deletingEnv, setDeletingEnv] = useState(false);
  const [selectingEnv, setSelectingEnv] = useState(false);
  const [checkingEnv, setCheckingEnv] = useState(false);
  const [createEnvError, setCreateEnvError] = useState("");
  const [updateEnvError, setUpdateEnvError] = useState("");
  const [deleteEnvError, setDeleteEnvError] = useState("");
  const [checkEnvError, setCheckEnvError] = useState("");
  const [checksByEnvironment, setChecksByEnvironment] = useState<Record<string, TestingEnvironmentConnectionCheck>>({});

  const [preview, setPreview] = useState<TestingCsvPreviewResponse | null>(null);
  const [previewLoading, setPreviewLoading] = useState(false);
  const [previewError, setPreviewError] = useState("");
  const [submitErrors, setSubmitErrors] = useState<CsvValidationError[]>([]);

  const [submitting, setSubmitting] = useState(false);
  const [submitError, setSubmitError] = useState("");
  const [retryReady, setRetryReady] = useState(false);
  const [downloadingId, setDownloadingId] = useState<string | null>(null);
  const [downloadError, setDownloadError] = useState("");

  const idempotencyKeyRef = useRef<string | null>(null);
  const envCreateKeyRef = useRef<{ signature: string; key: string } | null>(null);
  const previewSeq = useRef(0);
  const queryAppliedRef = useRef(false);

  const resetSubmissionKey = useCallback(() => {
    idempotencyKeyRef.current = null;
    setRetryReady(false);
    setSubmitError("");
    setSubmitErrors([]);
  }, []);

  const loadAll = useCallback(async (quiet = false) => {
    if (!quiet) setLoadState("loading");
    setLoadError("");
    try {
      const [catalogRes, envsRes, runsRes, draftsRes] = await Promise.all([
        apiRequest<TestingCatalogResponse>("/testing/catalog", { signal }),
        apiRequest<EnvironmentsResponse>("/testing/environments", { signal }),
        apiRequest<RunsResponse>("/testing/runs", { signal }),
        apiRequest<BugDraftsResponse>("/testing/bug-drafts", { signal }),
      ]);
      setCatalog(catalogRes);
      const envList = envsRes.environments.length > 0 ? envsRes.environments : catalogRes.environments;
      setEnvironments(envList);
      setRuns(runsRes.runs);
      setBugDrafts(draftsRes.bugDrafts);
      if (!quiet) {
        const initialEnvId = envsRes.selectedEnvironmentId || catalogRes.selectedEnvironmentId || envList[0]?.environmentId || SYNTHETIC_ENVIRONMENT_ID;
        setEnvironmentId(initialEnvId);
      }
      setLoadState("ready");
    } catch (caught) {
      if (signal.aborted || onAuthFailure(caught)) return;
      setLoadError(errorText(caught));
      if (!quiet) setLoadState("error");
    }
  }, [signal, onAuthFailure]);

  useEffect(() => {
    void loadAll();
  }, [loadAll]);

  const existingSources = catalog?.existingSources ?? [];

  useEffect(() => {
    if (!catalog || queryAppliedRef.current) return;
    queryAppliedRef.current = true;
    try {
      const params = new URLSearchParams(window.location.search);
      const qSource = params.get("source");
      const qJobId = params.get("jobId");
      const qDelId = params.get("deliverableId");
      const qVerId = params.get("versionId");
      if (qSource === "job_version" && qJobId && qDelId && qVerId) {
        const targetKey = `${qJobId}:${qDelId}:${qVerId}`;
        if (existingSources.some(item => optionKey(item) === targetKey)) {
          setSourceKind("job_version");
          setSelectedExistingKey(targetKey);
          return;
        }
      }
    } catch { /* abaikan query invalid */ }
    if (existingSources.length > 0) {
      const active = existingSources.find(item => item.isActive) ?? existingSources[0];
      setSelectedExistingKey(optionKey(active));
    }
  }, [catalog, existingSources]);

  const selectedExisting = useMemo(
    () => existingSources.find(item => optionKey(item) === selectedExistingKey) ?? null,
    [existingSources, selectedExistingKey],
  );

  const selectedEnv = useMemo(
    () => environments.find(env => env.environmentId === environmentId) ?? environments[0] ?? null,
    [environments, environmentId],
  );

  const runPreviewForFile = useCallback(async (file: File, targetEnvironmentId: TestingEnvironmentId) => {
    const seq = ++previewSeq.current;
    setPreviewLoading(true);
    setPreviewError("");
    setPreview(null);
    if (file.size > TESTING_CSV_MAX_BYTES) {
      setPreviewLoading(false);
      setPreviewError(`Ukuran file ${formatBytes(file.size)} melebihi batas maksimal ${formatBytes(TESTING_CSV_MAX_BYTES)}.`);
      return;
    }
    try {
      const form = new FormData();
      form.append("file", file, file.name);
      form.append("environmentId", targetEnvironmentId);
      const result = await apiRequest<TestingCsvPreviewResponse>("/testing/preview", {
        method: "POST",
        body: form,
        signal,
      });
      if (seq !== previewSeq.current) return;
      setPreview(result);
    } catch (caught) {
      if (seq !== previewSeq.current || signal.aborted || onAuthFailure(caught)) return;
      setPreviewError(errorText(caught));
    } finally {
      if (seq === previewSeq.current) setPreviewLoading(false);
    }
  }, [signal, onAuthFailure]);

  const runPreviewForExisting = useCallback(async (
    option: ExistingTestCaseVersionOption,
    targetEnvironmentId: TestingEnvironmentId,
  ) => {
    const seq = ++previewSeq.current;
    setPreviewLoading(true);
    setPreviewError("");
    setPreview(null);
    try {
      const result = await apiRequest<TestingCsvPreviewResponse>("/testing/preview", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          sourceKind: "job_version",
          environmentId: targetEnvironmentId,
          jobId: option.jobId,
          deliverableId: option.deliverableId,
          versionId: option.versionId,
        }),
        signal,
      });
      if (seq !== previewSeq.current) return;
      setPreview(result);
    } catch (caught) {
      if (seq !== previewSeq.current || signal.aborted || onAuthFailure(caught)) return;
      setPreviewError(errorText(caught));
    } finally {
      if (seq === previewSeq.current) setPreviewLoading(false);
    }
  }, [signal, onAuthFailure]);

  useEffect(() => {
    if (sourceKind === "job_version") {
      if (selectedExisting) {
        void runPreviewForExisting(selectedExisting, environmentId);
      } else {
        setPreview(null);
        setPreviewError("");
      }
      return;
    }
    if (selectedFile) {
      void runPreviewForFile(selectedFile, environmentId);
    } else {
      setPreview(null);
      setPreviewError("");
    }
  }, [sourceKind, selectedExisting, selectedFile, environmentId, runPreviewForExisting, runPreviewForFile]);

  async function handleSelectEnvironment(nextEnvId: TestingEnvironmentId) {
    setEnvironmentId(nextEnvId);
    setCheckEnvError("");
    resetSubmissionKey();
    setSelectingEnv(true);
    try {
      const res = await apiRequest<EnvironmentsResponse>("/testing/environments/select", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ environmentId: nextEnvId }),
        signal,
      });
      setEnvironments(res.environments);
      setEnvironmentId(res.selectedEnvironmentId);
    } catch (caught) {
      if (signal.aborted || onAuthFailure(caught)) return;
      setCheckEnvError(`Pilihan environment belum tersimpan. ${errorText(caught)}`);
    } finally {
      setSelectingEnv(false);
    }
  }

  async function handleCreateEnvironment(values: EnvironmentFormValues): Promise<boolean> {
    if (creatingEnv) return false;
    const parsed = parseCreateEnvironmentForm(values);
    if (!parsed.ok) {
      setCreateEnvError(parsed.message);
      return false;
    }
    const signature = JSON.stringify(parsed.data);
    const key = envCreateKeyRef.current?.signature === signature
      ? envCreateKeyRef.current.key
      : makeUuid();
    envCreateKeyRef.current = { signature, key };
    const request = createEnvironmentRequest(parsed.data, key);

    setCreatingEnv(true);
    setCreateEnvError("");
    setCheckEnvError("");
    try {
      const res = await apiRequest<CreateEnvironmentResponse>(request.path, {
        method: request.method,
        headers: {
          "Content-Type": "application/json",
          "Idempotency-Key": request.idempotencyKey ?? key,
        },
        body: JSON.stringify(request.json),
        signal,
      });
      envCreateKeyRef.current = null;
      setEnvironments(res.environments);
      setEnvironmentId(res.selectedEnvironmentId || res.environment.environmentId);
      resetSubmissionKey();
      return true;
    } catch (caught) {
      if (signal.aborted || onAuthFailure(caught)) return false;
      if (caught instanceof HttpError && caught.status >= 400 && caught.status < 500 && caught.status !== 409) {
        envCreateKeyRef.current = null;
      }
      setCreateEnvError(errorText(caught));
      return false;
    } finally {
      setCreatingEnv(false);
    }
  }

  async function handleUpdateEnvironment(environmentId: string, values: EnvironmentFormValues): Promise<boolean> {
    if (updatingEnv) return false;
    const current = environments.find(env => env.environmentId === environmentId);
    if (!current || current.isBuiltIn) {
      setUpdateEnvError("Environment tidak ditemukan pada daftar terbaru. Muat ulang lalu coba lagi.");
      return false;
    }
    const parsed = parseUpdateEnvironmentForm(current, values);
    if (!parsed.ok) {
      setUpdateEnvError(parsed.message);
      return false;
    }
    const request = updateEnvironmentRequest(environmentId, parsed.data);

    setUpdatingEnv(true);
    setUpdateEnvError("");
    setCheckEnvError("");
    try {
      const res = await apiRequest<UpdateTestingEnvironmentResponse>(request.path, {
        method: request.method,
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(request.json),
        signal,
      });
      setEnvironments(res.environments);
      setEnvironmentId(res.selectedEnvironmentId);
      setChecksByEnvironment(currentChecks => {
        const next = { ...currentChecks };
        delete next[environmentId];
        return next;
      });
      resetSubmissionKey();
      return true;
    } catch (caught) {
      if (signal.aborted || onAuthFailure(caught)) return false;
      setUpdateEnvError(errorText(caught));
      return false;
    } finally {
      setUpdatingEnv(false);
    }
  }

  async function handleDeleteEnvironment(environmentId: string): Promise<boolean> {
    if (deletingEnv) return false;
    const request = deleteEnvironmentRequest(environmentId);
    setDeletingEnv(true);
    setDeleteEnvError("");
    setCheckEnvError("");
    try {
      const res = await apiRequest<DeleteTestingEnvironmentResponse>(request.path, {
        method: request.method,
        signal,
      });
      setEnvironments(res.environments);
      setEnvironmentId(res.selectedEnvironmentId);
      setChecksByEnvironment(currentChecks => {
        const next = { ...currentChecks };
        delete next[environmentId];
        return next;
      });
      resetSubmissionKey();
      return true;
    } catch (caught) {
      if (signal.aborted || onAuthFailure(caught)) return false;
      setDeleteEnvError(errorText(caught));
      return false;
    } finally {
      setDeletingEnv(false);
    }
  }

  async function handleCheckConnection(targetEnvId: TestingEnvironmentId) {
    if (checkingEnv) return;
    const request = checkEnvironmentRequest(targetEnvId);
    setCheckingEnv(true);
    setCheckEnvError("");
    try {
      const res = await apiRequest<CheckTestingEnvironmentResponse>(request.path, {
        method: request.method,
        signal,
      });
      setChecksByEnvironment(current => ({ ...current, [res.check.environmentId]: res.check }));
      setEnvironments(current =>
        current.map(env => (env.environmentId === res.environment.environmentId ? res.environment : env)),
      );
    } catch (caught) {
      if (signal.aborted || onAuthFailure(caught)) return;
      setCheckEnvError(`Cek koneksi gagal. ${errorText(caught)}`);
    } finally {
      setCheckingEnv(false);
    }
  }

  function handleSourceChange(next: TestingSourceKind) {
    setSourceKind(next);
    setShowCasesPreview(false);
    resetSubmissionKey();
  }

  function handleFileChange(file: File | null) {
    setSelectedFile(file);
    setShowCasesPreview(false);
    resetSubmissionKey();
  }

  function loadSyntheticSample() {
    const sample = new File([SYNTHETIC_SAMPLE_CSV], "contoh_fixture_sintetis.csv", { type: "text/csv" });
    setSourceKind("uploaded_csv");
    setSelectedFile(sample);
    setShowCasesPreview(true);
    resetSubmissionKey();
  }

  function downloadSyntheticSample() {
    const blob = new Blob([SYNTHETIC_SAMPLE_CSV], { type: "text/csv;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    const link = document.createElement("a");
    link.href = url;
    link.download = "contoh_fixture_sintetis.csv";
    document.body.append(link);
    link.click();
    link.remove();
    window.setTimeout(() => URL.revokeObjectURL(url), 10_000);
  }

  function handleExistingChange(key: string) {
    setSelectedExistingKey(key);
    setShowCasesPreview(false);
    resetSubmissionKey();
  }

  async function submitRun() {
    if (submitting || !preview || !preview.valid) return;
    if (sourceKind === "uploaded_csv" && !selectedFile) return;
    if (sourceKind === "job_version" && !selectedExisting) return;

    const key = idempotencyKeyRef.current ?? makeUuid();
    idempotencyKeyRef.current = key;
    setSubmitting(true);
    setSubmitError("");
    setSubmitErrors([]);

    try {
      let result: CreateRunResponse;
      if (sourceKind === "uploaded_csv" && selectedFile) {
        const form = new FormData();
        form.append("file", selectedFile, selectedFile.name);
        form.append("environmentId", environmentId);
        if (note.trim()) form.append("note", note.trim());
        result = await apiRequest<CreateRunResponse>("/testing/runs", {
          method: "POST",
          headers: { "Idempotency-Key": key },
          body: form,
          signal,
        });
      } else if (selectedExisting) {
        result = await apiRequest<CreateRunResponse>("/testing/runs", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "Idempotency-Key": key,
          },
          body: JSON.stringify({
            sourceKind: "job_version",
            environmentId,
            jobId: selectedExisting.jobId,
            deliverableId: selectedExisting.deliverableId,
            versionId: selectedExisting.versionId,
            note: note.trim(),
          }),
          signal,
        });
      } else {
        return;
      }

      idempotencyKeyRef.current = null;
      setRetryReady(false);
      router.push(`/testing/${result.run.runId}`);
    } catch (caught) {
      if (signal.aborted || onAuthFailure(caught)) return;
      if (caught instanceof HttpError && caught.code === "INVALID_CSV_STRUCTURE") {
        idempotencyKeyRef.current = null;
        setRetryReady(false);
        setSubmitErrors(extractCsvErrors(caught.details));
        setSubmitError(errorText(caught));
      } else if (caught instanceof HttpError && caught.status >= 400 && caught.status < 500 && caught.status !== 409) {
        idempotencyKeyRef.current = null;
        setRetryReady(false);
        setSubmitError(errorText(caught));
      } else {
        // Pertahankan Idempotency-Key agar retry aman tanpa sesi atau draf bug ganda.
        setRetryReady(true);
        setSubmitError(`Pengiriman belum terkonfirmasi. ${errorText(caught)} Klik coba ulang untuk mengirim dengan kunci idempoten yang sama tanpa membuat sesi atau draf bug ganda.`);
      }
    } finally {
      setSubmitting(false);
    }
  }

  async function downloadRunCsv(run: TestingRun) {
    if (downloadingId) return;
    const path = safeApiPath(run.exportCsvUrl, `/api/v1/testing/runs/${encodeURIComponent(run.runId)}/export.csv`);
    setDownloadingId(run.runId);
    setDownloadError("");
    try {
      await downloadDeliverable(path, testedExportFileName(run.fileName, run.runId), signal);
    } catch (caught) {
      if (!signal.aborted && !onAuthFailure(caught)) setDownloadError(errorText(caught));
    } finally {
      setDownloadingId(null);
    }
  }

  const allValidationErrors = submitErrors.length > 0 ? submitErrors : (preview?.errors ?? []);
  const isRealEnvSelected = Boolean(selectedEnv?.isRealTarget && !selectedEnv?.isBuiltIn);
  const canSubmit = Boolean(preview?.valid && !previewLoading && !submitting && (
    (sourceKind === "uploaded_csv" && selectedFile) ||
    (sourceKind === "job_version" && selectedExisting)
  ));

  return (
    <main className="shell">
      <header className="topbar">
        <div className="brand">
          <span className="brand-mark" aria-hidden="true">QA</span>
          <span className="brand-text"><strong>Dashboard QA</strong><span>Menu Testing &amp; otomasi terbatas</span></span>
        </div>
        <nav className="topbar-nav" aria-label="Navigasi utama">
          <Link className="nav-link" href="/">Permintaan</Link>
          <Link className="nav-link" href="/testing" aria-current="page">Testing</Link>
        </nav>
        <div className="topbar-account">
          <span>{user.email ?? "Akun aktif"}</span>
          <button type="button" className="link-button" onClick={onLogout}>Keluar</button>
        </div>
      </header>

      <section className="page-head" aria-labelledby="testing-title">
        <div>
          <p className="eyebrow">MENU TESTING</p>
          <h1 id="testing-title">Jalankan test case CSV</h1>
          <p className="page-lede">
            Tambah atau pilih environment uji terdaftar, cek koneksi halaman awal, periksa pratinjau pemetaan skenario tetap dan alasan terblokir, lalu jalankan dalam satu tindakan.
          </p>
        </div>
        <div className="page-actions">
          <span className="fixture-pill">
            {isRealEnvSelected
              ? `Environment: ${selectedEnv?.label ?? "Staging HTTPS terdaftar"}`
              : "Fixture sintetis · Bukan tes target asli"}
          </span>
        </div>
      </section>

      {isRealEnvSelected ? (
        <div className="banner banner-info fixture-banner" role="note">
          <strong>Environment HTTPS terdaftar dipilih ({selectedEnv?.label}).</strong>
          <p>
            Browser tidak pernah memindai, melakukan crawling, atau mengirim request langsung ke URL input. Registry server menentukan entry point baca-saja dan skenario tetap (navigasi rute terdaftar serta cek judul/teks). Case tanpa mapping skenario tetap atau gangguan koneksi akan tercatat <strong>Terblokir</strong> tanpa membuat draf Bug Report palsu.
          </p>
        </div>
      ) : (
        <div className="banner banner-warn fixture-banner" role="note">
          <strong>Sesi berjalan pada lingkungan fixture sintetis bawaan (bukan situs target asli).</strong>
          <p>
            File CSV sumber disimpan immutable sebagai referensi berstatus <strong>Draft</strong>; artefak dan hasil job lama tidak diubah. Untuk menguji staging aplikasi, klik <strong>+ Tambah environment</strong> di bawah lalu jalankan <strong>Cek koneksi</strong>.
          </p>
        </div>
      )}

      {loadState === "loading" && <p className="empty" role="status">Memuat katalog Testing, daftar environment, dan riwayat sesi…</p>}

      {loadState === "error" && (
        <div className="empty" role="alert">
          <strong>Menu Testing belum dapat dimuat</strong>
          <p>{loadError}</p>
          <button type="button" className="button button-primary" onClick={() => void loadAll()}>Coba lagi</button>
        </div>
      )}

      {loadState === "ready" && catalog && (
        <div className="testing-layout">
          <section className="panel" aria-labelledby="runner-form-title">
            <div className="panel-head">
              <div>
                <h2 id="runner-form-title">Mulai sesi Testing</h2>
                <p className="panel-lede">Pilih atau tambahkan environment uji, lalu unggah CSV baru atau pilih versi Test Case lama.</p>
              </div>
            </div>

            <TestingEnvironmentsCard
              environments={environments}
              selectedEnvironmentId={environmentId}
              checks={checksByEnvironment}
              onSelectEnvironment={nextId => void handleSelectEnvironment(nextId)}
              onCreateEnvironment={handleCreateEnvironment}
              onUpdateEnvironment={handleUpdateEnvironment}
              onDeleteEnvironment={handleDeleteEnvironment}
              onCheckConnection={handleCheckConnection}
              creating={creatingEnv}
              updating={updatingEnv}
              deleting={deletingEnv}
              checking={checkingEnv}
              selecting={selectingEnv}
              createError={createEnvError}
              updateError={updateEnvError}
              deleteError={deleteEnvError}
              checkError={checkEnvError}
              disabled={submitting}
            />

            <fieldset className="field">
              <legend className="field-label">Sumber Test Case CSV</legend>
              <div className="source-tabs" role="radiogroup" aria-label="Pilih sumber CSV">
                <label className={`source-tab ${sourceKind === "uploaded_csv" ? "is-active" : ""}`}>
                  <input
                    type="radio"
                    name="sourceKind"
                    value="uploaded_csv"
                    checked={sourceKind === "uploaded_csv"}
                    onChange={() => handleSourceChange("uploaded_csv")}
                    disabled={submitting}
                  />
                  <span>
                    <strong>Unggah CSV baru</strong>
                    <small>Simpan sebagai sumber CSV immutable (maks. 512 KiB)</small>
                  </span>
                </label>
                <label className={`source-tab ${sourceKind === "job_version" ? "is-active" : ""}`}>
                  <input
                    type="radio"
                    name="sourceKind"
                    value="job_version"
                    checked={sourceKind === "job_version"}
                    onChange={() => handleSourceChange("job_version")}
                    disabled={submitting}
                  />
                  <span>
                    <strong>Versi Test Case lama</strong>
                    <small>{existingSources.length} versi tersimpan dari job milikmu</small>
                  </span>
                </label>
              </div>
            </fieldset>

            {sourceKind === "uploaded_csv" ? (
              <div className="field testing-source-field">
                <label className="field-label" htmlFor="testing-csv-file">File CSV Test Case (.csv)</label>
                <input
                  id="testing-csv-file"
                  className="input file-input"
                  type="file"
                  accept=".csv,text/csv"
                  disabled={submitting}
                  onChange={event => handleFileChange(event.target.files?.[0] ?? null)}
                />
                <div className="sample-csv-row">
                  <button
                    type="button"
                    className="button button-quiet"
                    disabled={submitting}
                    onClick={loadSyntheticSample}
                  >
                    Muat contoh CSV fixture sintetis
                  </button>
                  <button
                    type="button"
                    className="link-button"
                    disabled={submitting}
                    onClick={downloadSyntheticSample}
                  >
                    Unduh contoh CSV
                  </button>
                  {selectedFile && (
                    <span className="help sample-file-active">Dipilih: <strong className="mono">{selectedFile.name}</strong></span>
                  )}
                </div>
                <p className="help">
                  Format CSV UTF-8 RFC 4180, maksimal {formatBytes(TESTING_CSV_MAX_BYTES)} dan 200 case per sesi. File sumber disimpan utuh sebagai Draft.
                </p>
              </div>
            ) : (
              <div className="field testing-source-field">
                <label className="field-label" htmlFor="testing-existing-version">Pilih versi Test Case dari job lama</label>
                {existingSources.length === 0 ? (
                  <p className="empty-inline">Belum ada versi Test Case CSV yang siap di job lama. Gunakan jalur Unggah CSV baru.</p>
                ) : (
                  <select
                    id="testing-existing-version"
                    className="input select"
                    value={selectedExistingKey}
                    onChange={event => handleExistingChange(event.target.value)}
                    disabled={submitting}
                  >
                    {existingSources.map(item => (
                      <option key={optionKey(item)} value={optionKey(item)}>
                        v{item.versionNumber} · {item.fileName} ({item.isActive ? "Aktif" : "Versi lama"} · {item.documentStatus === "final" ? "Final" : "Draft"}) — {item.targetUrl}
                      </option>
                    ))}
                  </select>
                )}
              </div>
            )}

            <div className="field">
              <label className="field-label" htmlFor="testing-note">Catatan sesi (opsional)</label>
              <input
                id="testing-note"
                className="input"
                type="text"
                maxLength={500}
                value={note}
                onChange={event => {
                  setNote(event.target.value);
                  resetSubmissionKey();
                }}
                placeholder="Contoh: uji skenario navigasi pada Unity Staging"
                disabled={submitting}
              />
            </div>

            {previewLoading && <p className="empty-inline" role="status">Memvalidasi struktur CSV dan memetakan skenario tetap untuk environment terpilih…</p>}
            {previewError && <p className="banner banner-error" role="alert">Pratinjau gagal. {previewError}</p>}

            {allValidationErrors.length > 0 && (
              <div className="csv-errors-box" role="alert">
                <strong>Struktur CSV perlu diperbaiki ({allValidationErrors.length} error)</strong>
                <ul className="csv-errors-list">
                  {allValidationErrors.map((err, idx) => (
                    <li key={`${err.row}-${err.column}-${err.code}-${idx}`}>
                      <span className="mono csv-loc">Baris {err.row}, Kolom {err.column}</span>
                      <span className="mono csv-code">{err.code}</span>
                      <span>{err.message}</span>
                    </li>
                  ))}
                </ul>
              </div>
            )}

            {preview && preview.valid && (
              <div className="preview-summary-box" data-runnable={preview.hasRunnableCases ? "true" : "false"}>
                <div className="preview-summary-head">
                  <div>
                    <strong>
                      {preview.hasRunnableCases
                        ? "CSV valid · Siap dijalankan"
                        : "CSV valid · Belum ada case yang bisa dijalankan"}
                    </strong>
                    <p className="help">
                      Target pratinjau: <strong>{preview.environmentName}</strong> · {preview.fileName} · {formatBytes(preview.sizeBytes)} · SHA-256 <span className="mono">{preview.fileSha256.slice(0, 12)}…</span>
                    </p>
                  </div>
                  <button
                    type="button"
                    className="link-button"
                    aria-expanded={showCasesPreview}
                    onClick={() => setShowCasesPreview(current => !current)}
                  >
                    {showCasesPreview ? "Sembunyikan daftar case" : `Lihat ${preview.totalCases} case`}
                  </button>
                </div>

                <div className="run-counts">
                  <span className="count-pill count-total">Total: {preview.totalCases}</span>
                  <span className="count-pill count-passed">Siap dijalankan: {preview.mappedCount}</span>
                  {preview.translatedCount > 0 && (
                    <span className="count-pill count-passed">Diterjemahkan: {preview.translatedCount}</span>
                  )}
                  <span className="count-pill count-blocked">Terblokir: {preview.blockedCount}</span>
                </div>

                {!preview.hasRunnableCases ? (
                  <p className="preview-warning-note">
                    {isRealEnvSelected && !preview.registryMatched
                      ? `Struktur CSV sah (${preview.totalCases} case), tetapi target "${preview.environmentName}" belum siap dipakai sehingga seluruh case ditandai Terblokir. Jalankan Cek koneksi, periksa path halaman awal dan teks harapan, lalu coba lagi.`
                      : `Struktur CSV sah dan ${preview.totalCases} case terbaca, tetapi belum ada case yang cocok dengan skenario tetap pada environment "${preview.environmentName}". Jika tetap dijalankan, seluruh case akan tercatat Terblokir beserta alasannya tanpa membuat draf Bug Report palsu.`}
                  </p>
                ) : preview.blockedCount > 0 ? (
                  <p className="help">
                    {preview.mappedCount} case cocok dengan skenario tetap pada <strong>{preview.environmentName}</strong>, sedangkan {preview.blockedCount} case lainnya akan tercatat <strong>Terblokir</strong> beserta alasannya.
                  </p>
                ) : null}

                {showCasesPreview && (
                  <ul className="preview-cases-list">
                    {preview.cases.map((item: TestingPreviewCase) => (
                      <li key={item.caseKey} className="preview-case-item" data-translation={item.translationStatus}>
                        <div className="preview-case-top">
                          <div>
                            <strong className="mono">{item.caseKey}</strong> — {item.title}
                          </div>
                          <span className={`artifact-badge ${item.translationStatus === "blocked" ? "artifact-badge-draft" : "artifact-badge-version"}`}>
                            {translationLabel[item.translationStatus]}
                          </span>
                        </div>
                        {item.actionSummary && (
                          <p className="preview-case-detail">
                            Skenario terpetakan: <span className="mono">{item.actionSummary}</span>
                          </p>
                        )}
                        {item.blockReason && (
                          <p className="preview-case-reason">
                            Alasan terblokir: {item.blockReason}
                          </p>
                        )}
                      </li>
                    ))}
                  </ul>
                )}
              </div>
            )}

            {submitError && (
              <div className="banner banner-error" role="alert">
                <p>{submitError}</p>
                {retryReady && (
                  <button
                    type="button"
                    className="button button-quiet"
                    disabled={submitting}
                    onClick={() => void submitRun()}
                  >
                    {submitting ? "Mengulang…" : "Coba ulang tanpa duplikasi"}
                  </button>
                )}
              </div>
            )}

            <div className="runner-submit-bar">
              <p className="help">
                Satu tindakan akan menyimpan sumber CSV immutable, membuat sesi idempoten pada <strong>{selectedEnv?.label ?? "environment terpilih"}</strong>, dan membuka halaman progres.
              </p>
              <button
                type="button"
                className="button button-primary"
                disabled={!canSubmit}
                onClick={() => void submitRun()}
              >
                {submitting
                  ? (sourceKind === "uploaded_csv" ? "Mengunggah & menjalankan…" : "Menjalankan sesi…")
                  : (sourceKind === "uploaded_csv" ? "Unggah & jalankan" : "Jalankan")}
              </button>
            </div>
          </section>

          <aside className="testing-sidebar">
            <section className="panel" aria-labelledby="recent-runs-title">
              <div className="panel-head">
                <div>
                  <h2 id="recent-runs-title">Riwayat sesi Testing</h2>
                  <p className="panel-lede">{runs.length} sesi terbaru · buka kapan saja untuk cek progres atau unduh hasil.</p>
                </div>
                <button type="button" className="link-button" onClick={() => void loadAll(true)}>Muat ulang</button>
              </div>

              {downloadError && <p className="banner banner-error" role="alert">{downloadError}</p>}

              {runs.length === 0 ? (
                <p className="empty-inline">Belum ada sesi Testing. Mulai sesi pertama dari formulir di samping.</p>
              ) : (
                <ul className="runs-list">
                  {runs.map(run => {
                    const isFixtureRun = run.environment === "synthetic_fixture";
                    const envBadgeText = run.environmentName || (isFixtureRun ? "Fixture sintetis" : "Staging terdaftar");
                    return (
                      <li className="run-row" key={run.runId}>
                        <div className="run-row-main">
                          <div className="run-row-title">
                            <strong className="mono">#{shortId(run.runId)}</strong>
                            <StatusChip tone={runStatusTone[run.status]}>{runStatusLabel[run.status]}</StatusChip>
                            <span className={`artifact-badge ${isFixtureRun ? "artifact-badge-draft" : "artifact-badge-version"}`}>
                              {envBadgeText}
                            </span>
                          </div>
                          <p className="run-row-meta">
                            {run.sourceKind === "uploaded_csv" ? "CSV unggahan" : `Versi job v${run.versionNumber}`} · {run.fileName} · {formatDateTime(run.createdAt)}
                          </p>
                          <div className="run-counts">
                            <span className="count-pill count-passed">Lulus: {run.counts.passed}</span>
                            <span className="count-pill count-failed">Gagal: {run.counts.failed}</span>
                            <span className="count-pill count-blocked">Terblokir: {run.counts.blocked}</span>
                            <span className="count-pill count-skipped">Dilewati: {run.counts.skipped}</span>
                          </div>
                        </div>
                        <div className="run-row-actions">
                          <Link className="button button-primary" href={`/testing/${run.runId}`}>Buka sesi</Link>
                          {run.status === "completed" && (
                            <button
                              type="button"
                              className="button button-quiet"
                              disabled={downloadingId !== null}
                              onClick={() => void downloadRunCsv(run)}
                            >
                              {downloadingId === run.runId ? "Mengunduh…" : "Unduh CSV"}
                            </button>
                          )}
                        </div>
                      </li>
                    );
                  })}
                </ul>
              )}
            </section>

            <section className="panel" aria-labelledby="bug-drafts-title">
              <div className="panel-head">
                <div>
                  <h2 id="bug-drafts-title">Draf Bug Report ({bugDrafts.length})</h2>
                  <p className="panel-lede">Dibuat otomatis dari kegagalan assertion berbukti; retry menautkan sesi tanpa duplikasi.</p>
                </div>
              </div>

              {bugDrafts.length === 0 ? (
                <p className="empty-inline">Belum ada draf Bug Report dari sesi Testing.</p>
              ) : (
                <ul className="bug-drafts-list">
                  {bugDrafts.slice(0, 10).map(draft => (
                    <li key={draft.bugDraftId} className="bug-draft-item">
                      <div className="run-row-title">
                        <strong className="mono">{draft.caseKey}</strong>
                        <span className="artifact-badge artifact-badge-draft">Draft</span>
                        <span className="artifact-badge artifact-badge-archived">{draft.occurrenceCount}× sesi</span>
                      </div>
                      <p className="bug-draft-title">{draft.title}</p>
                      <Link className="link-button" href={`/testing/bug-drafts/${draft.bugDraftId}`}>
                        Buka draf Bug Report
                      </Link>
                    </li>
                  ))}
                </ul>
              )}
            </section>
          </aside>
        </div>
      )}
    </main>
  );
}
