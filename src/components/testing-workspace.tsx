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
import { formatSharePercent } from "@/components/dashboard-metrics";
import DashboardShell from "@/components/dashboard-shell";
import {
  IconBolt,
  IconDownload,
  IconPlus,
  IconRefresh,
  IconSearch,
  IconSpreadsheet,
  IconUpload,
} from "@/components/icons";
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
import {
  TESTING_XLSX_MAX_BYTES,
  buildUploadedXlsxPreviewForm,
  buildUploadedXlsxRunForm,
  buildWorkbookJobVersionPreviewRequest,
  buildWorkbookUploadPreviewForm,
  explainXlsxError,
  isLegacyXlsFileName,
  isXlsxFileName,
  isXlsxRunEligibleForExport,
  resolveRunnerPreviewDisplay,
  type WorkbookPreviewResponse,
} from "@/components/testing-xlsx-client";
import { KpiCard, StatusChip, formatBytes, formatDateTime, shortId, type Tone } from "@/components/ui";

const runStatusLabel: Record<TestRunStatus, string> = {
  created: "Antrean",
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

  const [sourceKind, setSourceKind] = useState<TestingSourceKind>("job_version");
  const [environmentId, setEnvironmentId] = useState<TestingEnvironmentId>(SYNTHETIC_ENVIRONMENT_ID);
  const [selectedFile, setSelectedFile] = useState<File | null>(null);
  const [fileNotice, setFileNotice] = useState("");
  const [selectedExistingKey, setSelectedExistingKey] = useState<string>("");
  const [note, setNote] = useState("");
  const [showCasesPreview, setShowCasesPreview] = useState(false);
  const [showWorkbookCases, setShowWorkbookCases] = useState(false);
  const [runQuery, setRunQuery] = useState("");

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
  const [workbookPreview, setWorkbookPreview] = useState<WorkbookPreviewResponse | null>(null);
  const [workbookPreviewError, setWorkbookPreviewError] = useState("");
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
      setSourceKind("job_version");
    } else {
      setSourceKind("uploaded_csv");
    }
  }, [catalog, existingSources]);

  const selectedExisting = useMemo(
    () => existingSources.find(item => optionKey(item) === selectedExistingKey) ?? null,
    [existingSources, selectedExistingKey],
  );

  const selectedExistingIsXlsx = Boolean(
    sourceKind === "job_version" && selectedExisting && isXlsxFileName(selectedExisting.fileName),
  );
  const selectedUploadIsXlsx = Boolean(
    sourceKind !== "job_version" && selectedFile && isXlsxFileName(selectedFile.name),
  );
  const previewDisplay = useMemo(
    () => (preview ? resolveRunnerPreviewDisplay(preview, selectedExisting) : null),
    [preview, selectedExisting],
  );

  const workbookCaseByKey = useMemo(() => {
    const map = new Map<string, WorkbookPreviewResponse["cases"][number]>();
    for (const item of workbookPreview?.cases ?? []) {
      map.set(item.key, item);
    }
    return map;
  }, [workbookPreview]);

  const workbookSheetCount = useMemo(() => {
    if (!workbookPreview) return 0;
    return new Set(workbookPreview.cases.map(item => item.sheet)).size;
  }, [workbookPreview]);

  const selectedEnv = useMemo(
    () => environments.find(env => env.environmentId === environmentId) ?? environments[0] ?? null,
    [environments, environmentId],
  );

  const metrics = useMemo(() => {
    let passed = 0;
    let failed = 0;
    let blocked = 0;
    let totalCases = 0;
    let activeRuns = 0;
    const completedTimes: string[] = [];
    const activeTimes: string[] = [];
    const problemTimes: string[] = [];
    const allTimes: string[] = [];

    for (const run of runs) {
      const stamp = run.finishedAt ?? run.startedAt ?? run.createdAt;
      allTimes.push(stamp);
      passed += run.counts.passed;
      failed += run.counts.failed;
      blocked += run.counts.blocked;
      totalCases += run.counts.total;
      if (run.status === "running" || run.status === "created") {
        activeRuns += 1;
        activeTimes.push(stamp);
      }
      if (run.status === "completed") completedTimes.push(stamp);
      if (run.status === "failed" || run.counts.failed > 0 || run.counts.blocked > 0) {
        problemTimes.push(stamp);
      }
    }
    return {
      totalRuns: runs.length,
      activeRuns,
      passed,
      failed,
      blocked,
      totalCases,
      allTimes,
      completedTimes,
      activeTimes,
      problemTimes,
    };
  }, [runs]);

  const filteredRuns = useMemo(() => {
    const needle = runQuery.trim().toLowerCase();
    if (!needle) return runs;
    return runs.filter(run =>
      [run.fileName, run.runId, run.environmentName ?? "", run.note ?? "", runStatusLabel[run.status]]
        .join(" ")
        .toLowerCase()
        .includes(needle),
    );
  }, [runs, runQuery]);

  const runPreviewForFile = useCallback(async (file: File, targetEnvironmentId: TestingEnvironmentId) => {
    const seq = ++previewSeq.current;
    setPreviewLoading(true);
    setPreviewError("");
    setWorkbookPreviewError("");
    setPreview(null);
    setWorkbookPreview(null);

    if (isXlsxFileName(file.name)) {
      if (file.size > TESTING_XLSX_MAX_BYTES) {
        setPreviewLoading(false);
        setWorkbookPreviewError(`Ukuran workbook ${formatBytes(file.size)} melebihi batas maksimal ${formatBytes(TESTING_XLSX_MAX_BYTES)}.`);
        return;
      }
      try {
        const result = await apiRequest<WorkbookPreviewResponse>("/testing/workbooks/preview", {
          method: "POST",
          body: buildWorkbookUploadPreviewForm(file),
          signal,
        });
        if (seq !== previewSeq.current) return;
        setWorkbookPreview(result);
        try {
          const runnerPreview = await apiRequest<TestingCsvPreviewResponse>("/testing/preview", {
            method: "POST",
            body: buildUploadedXlsxPreviewForm(file, targetEnvironmentId),
            signal,
          });
          if (seq !== previewSeq.current) return;
          setPreview(runnerPreview);
        } catch (caughtRunner) {
          if (seq !== previewSeq.current || signal.aborted || onAuthFailure(caughtRunner)) return;
          setPreviewError(explainXlsxError(caughtRunner, errorText(caughtRunner)));
        }
      } catch (caught) {
        if (seq !== previewSeq.current || signal.aborted || onAuthFailure(caught)) return;
        setWorkbookPreviewError(explainXlsxError(caught, errorText(caught)));
      } finally {
        if (seq === previewSeq.current) setPreviewLoading(false);
      }
      return;
    }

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
    setWorkbookPreviewError("");
    setPreview(null);
    setWorkbookPreview(null);

    const isXlsx = isXlsxFileName(option.fileName);
    const runnerPreviewPromise = apiRequest<TestingCsvPreviewResponse>("/testing/preview", {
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
    }).then(data => ({ ok: true as const, data }))
      .catch(caught => ({ ok: false as const, error: caught }));

    const workbookReq = isXlsx
      ? buildWorkbookJobVersionPreviewRequest({
        jobId: option.jobId,
        deliverableId: option.deliverableId,
        versionId: option.versionId,
      })
      : null;

    const workbookPreviewPromise = workbookReq
      ? apiRequest<WorkbookPreviewResponse>(workbookReq.path, {
        method: workbookReq.method,
        headers: workbookReq.headers,
        body: workbookReq.body,
        signal,
      }).then(data => ({ ok: true as const, data }))
        .catch(caught => ({ ok: false as const, error: caught }))
      : Promise.resolve(null);

    try {
      const [runnerOutcome, workbookOutcome] = await Promise.all([runnerPreviewPromise, workbookPreviewPromise]);
      if (seq !== previewSeq.current || signal.aborted) return;

      if (workbookOutcome) {
        if (workbookOutcome.ok) {
          setWorkbookPreview(workbookOutcome.data);
        } else if (!onAuthFailure(workbookOutcome.error)) {
          setWorkbookPreviewError(explainXlsxError(workbookOutcome.error, errorText(workbookOutcome.error)));
        }
      }

      if (runnerOutcome.ok) {
        setPreview(runnerOutcome.data);
      } else if (!onAuthFailure(runnerOutcome.error)) {
        setPreviewError(explainXlsxError(runnerOutcome.error, errorText(runnerOutcome.error)));
      }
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
        setWorkbookPreview(null);
        setPreviewError("");
        setWorkbookPreviewError("");
      }
      return;
    }
    if (selectedFile) {
      void runPreviewForFile(selectedFile, environmentId);
    } else {
      setPreview(null);
      setWorkbookPreview(null);
      setPreviewError("");
      setWorkbookPreviewError("");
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

  async function handleUpdateEnvironment(targetEnvId: string, values: EnvironmentFormValues): Promise<boolean> {
    if (updatingEnv) return false;
    const current = environments.find(env => env.environmentId === targetEnvId);
    if (!current || current.isBuiltIn) {
      setUpdateEnvError("Environment tidak ditemukan pada daftar terbaru. Muat ulang lalu coba lagi.");
      return false;
    }
    const parsed = parseUpdateEnvironmentForm(current, values);
    if (!parsed.ok) {
      setUpdateEnvError(parsed.message);
      return false;
    }
    const request = updateEnvironmentRequest(targetEnvId, parsed.data);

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
        delete next[targetEnvId];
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

  async function handleDeleteEnvironment(targetEnvId: string): Promise<boolean> {
    if (deletingEnv) return false;
    const request = deleteEnvironmentRequest(targetEnvId);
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
        delete next[targetEnvId];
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
    if (next === sourceKind) return;
    previewSeq.current++;
    setPreviewLoading(false);
    setSourceKind(next);
    setShowCasesPreview(false);
    setShowWorkbookCases(false);
    setFileNotice("");
    setPreview(null);
    setWorkbookPreview(null);
    setPreviewError("");
    setWorkbookPreviewError("");
    resetSubmissionKey();
  }

  function handleFileChange(file: File | null) {
    setFileNotice("");
    setShowCasesPreview(false);
    setShowWorkbookCases(false);
    resetSubmissionKey();
    if (file && isLegacyXlsFileName(file.name)) {
      setSelectedFile(null);
      setPreview(null);
      setWorkbookPreview(null);
      setPreviewError("");
      setWorkbookPreviewError("");
      setFileNotice(
        `File "${file.name}" memakai format lama .xls yang tidak didukung. Simpan ulang sebagai .xlsx (maks. 3 MiB) atau .csv (maks. 512 KiB) untuk pratinjau, jalankan sesi, dan ekspor hasil.`,
      );
      return;
    }
    setSelectedFile(file);
  }

  function loadSyntheticSample() {
    const sample = new File([SYNTHETIC_SAMPLE_CSV], "contoh_fixture_sintetis.csv", { type: "text/csv" });
    setSourceKind("uploaded_csv");
    setFileNotice("");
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
    setShowWorkbookCases(false);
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
        const form = buildUploadedXlsxRunForm(selectedFile, environmentId, note);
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
      } else if (caught instanceof HttpError && caught.code === "INVALID_WORKBOOK") {
        idempotencyKeyRef.current = null;
        setRetryReady(false);
        setSubmitError(explainXlsxError(caught, errorText(caught)));
      } else if (caught instanceof HttpError && caught.status >= 400 && caught.status < 500 && caught.status !== 409) {
        idempotencyKeyRef.current = null;
        setRetryReady(false);
        setSubmitError(explainXlsxError(caught, errorText(caught)));
      } else {
        // Pertahankan Idempotency-Key agar retry aman tanpa sesi atau draf bug ganda.
        setRetryReady(true);
        setSubmitError(`Pengiriman belum terkonfirmasi. ${explainXlsxError(caught, errorText(caught))} Klik coba ulang untuk mengirim dengan kunci idempoten yang sama tanpa membuat sesi atau draf bug ganda.`);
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
    <DashboardShell
      active="automation"
      userEmail={user.email}
      onLogout={onLogout}
      automationBadgeCount={loadState === "ready" ? runs.length : undefined}
    >
      <section className="page-header" aria-labelledby="testing-title">
        <div className="page-header-copy">
          <h1 id="testing-title">Automation Testing</h1>
          <p className="page-subtitle">
            Pilih versi Test Case dari dashboard atau unggah file CSV/XLSX, verifikasi environment, jalankan sesi, lalu simpan &amp; unduh versi hasil tanpa menimpa dokumen sumber.
          </p>
        </div>
        <div className="page-header-actions">
          <span className={`env-active-pill ${isRealEnvSelected ? "is-real" : "is-fixture"}`}>
            {isRealEnvSelected
              ? `Environment: ${selectedEnv?.label ?? "Staging HTTPS terdaftar"}`
              : "Mode aktif: Fixture sintetis"}
          </span>
          <Link className="button button-primary" href="/permintaan/baru">
            <IconPlus size={15} />
            <span>Generate Test Case</span>
          </Link>
        </div>
      </section>

      <section className="kpi-grid" aria-label="Ringkasan sesi automation testing">
        <KpiCard
          label="Total Sesi"
          value={metrics.totalRuns}
          sublabel={`${metrics.activeRuns} berjalan`}
          detail={`${existingSources.length} versi sumber`}
          variant="progress"
          timestamps={metrics.allTimes}
          loading={loadState === "loading"}
        />
        <KpiCard
          label="Case Lulus"
          value={metrics.passed}
          sublabel={formatSharePercent(metrics.passed, metrics.totalCases)}
          detail={`dari ${metrics.totalCases} case`}
          variant="finished"
          timestamps={metrics.completedTimes}
          loading={loadState === "loading"}
        />
        <KpiCard
          label="Case Terblokir"
          value={metrics.blocked}
          sublabel={formatSharePercent(metrics.blocked, metrics.totalCases)}
          detail="tanpa mapping / klik / koneksi"
          variant="pending"
          timestamps={metrics.problemTimes}
          loading={loadState === "loading"}
        />
        <KpiCard
          label="Gagal & Draf Bug"
          value={metrics.failed}
          sublabel={`${bugDrafts.length} draf bug`}
          detail="assertion berbukti"
          variant="blocked"
          timestamps={metrics.problemTimes}
          loading={loadState === "loading"}
        />
      </section>

      <div className={`banner ${isRealEnvSelected ? "banner-info" : "banner-warn"} fixture-banner`} role="note">
        <div className="banner-title-row">
          <strong>
            {isRealEnvSelected
              ? `Environment HTTPS terdaftar aktif (${selectedEnv?.label}) · Dukungan XLSX & batas runner`
              : "Mode Fixture Sintetis aktif (bukan pengujian situs target asli) · Dukungan XLSX & batas runner"}
          </strong>
          <span className="capability-pill capability-ready">Pratinjau, run, dan ekspor CSV/XLSX</span>
        </div>
        <p>
          <strong>Status dukungan aktual:</strong> Versi Test Case <strong>.xlsx</strong> maupun <strong>.csv</strong> dari dashboard maupun unggahan privat dapat dipratinjau, dijalankan pada mode environment terpilih, dan hasil <strong>Lulus/Gagal</strong> dari run XLSX disimpan sebagai versi workbook baru tanpa menimpa sumber. Jalur unggahan <strong>.xlsx</strong> memakai penyimpanan workbook privat milik akunmu. Aksi <strong>klik staging tetap ditandai Terblokir</strong> (ditunda; tanpa fetch/bukti palsu karena belum ada worker browser terisolasi dengan kontrol egress). Generator lokal berbasis aturan (PDF &amp; DOCX lokal, bukan AI; hasil berupa draf yang perlu ditinjau) tersedia pada halaman detail permintaan.
        </p>
      </div>

      {loadState === "loading" && (
        <div className="empty-box" role="status">
          <strong>Memuat ruang Automation Testing…</strong>
          <span>Mengambil daftar versi test case, environment uji, riwayat sesi, dan draf bug.</span>
        </div>
      )}

      {loadState === "error" && (
        <div className="empty-box" role="alert">
          <strong>Automation Testing belum dapat dimuat</strong>
          <span>{loadError}</span>
          <button type="button" className="button button-primary" onClick={() => void loadAll()}>Coba lagi</button>
        </div>
      )}

      {loadState === "ready" && catalog && (
        <div className="testing-layout">
          <section className="panel" aria-labelledby="runner-form-title">
            <div className="panel-head">
              <div>
                <h2 id="runner-form-title">Jalankan Sesi Automation</h2>
                <p className="panel-lede">
                  Atur environment uji, pilih versi dashboard (XLSX/CSV) atau unggah file CSV atau XLSX, periksa pratinjau, lalu jalankan.
                </p>
              </div>
            </div>

            <div id="environments">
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
            </div>

            <fieldset className="field">
              <legend className="field-label">Sumber Dokumen Test Case</legend>
              <div className="source-tabs" role="radiogroup" aria-label="Pilih sumber dokumen test case">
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
                    <strong>Pilih dari Dashboard (CSV / XLSX)</strong>
                    <small>{existingSources.length} versi tersimpan · dukung preview, run &amp; ekspor versi baru</small>
                  </span>
                </label>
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
                    <strong>Unggah File (CSV / XLSX)</strong>
                    <small>CSV maks. 512 KiB · XLSX maks. 3 MiB</small>
                  </span>
                </label>
              </div>
            </fieldset>

            {sourceKind === "uploaded_csv" ? (
              <div className="field testing-source-field">
                <div className="field-label-row">
                  <label className="field-label" htmlFor="testing-csv-file">File Test Case (.csv atau .xlsx)</label>
                  <div className="tag-list">
                    <span className="capability-pill capability-ready">.csv</span>
                    <span className="capability-pill capability-privacy">.xlsx</span>
                  </div>
                </div>
                <label className="upload-dropzone" htmlFor="testing-csv-file">
                  <IconUpload size={18} />
                  <div>
                    <strong>{selectedFile ? selectedFile.name : "Pilih file .csv atau .xlsx"}</strong>
                    <span>
                      {selectedFile
                        ? selectedUploadIsXlsx
                          ? `${formatBytes(selectedFile.size)} · Workbook XLSX disimpan privat saat run`
                          : `${formatBytes(selectedFile.size)} · CSV UTF-8 disimpan immutable sebagai Draft`
                        : `CSV maks. ${formatBytes(TESTING_CSV_MAX_BYTES)} (run & ekspor CSV) · XLSX maks. ${formatBytes(TESTING_XLSX_MAX_BYTES)} (template 15 kolom)`}
                    </span>
                  </div>
                  <input
                    id="testing-csv-file"
                    className="visually-hidden"
                    type="file"
                    accept=".csv,.xlsx,text/csv,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
                    disabled={submitting}
                    onChange={event => handleFileChange(event.target.files?.[0] ?? null)}
                  />
                </label>
                {fileNotice && (
                  <p className="banner banner-warn requirement-gap-note" role="alert">{fileNotice}</p>
                )}
                <div className="sample-csv-row">
                  <button
                    type="button"
                    className="button button-quiet button-sm"
                    disabled={submitting}
                    onClick={loadSyntheticSample}
                  >
                    <IconSpreadsheet size={15} />
                    <span>Muat contoh CSV fixture sintetis</span>
                  </button>
                  <button
                    type="button"
                    className="link-button"
                    disabled={submitting}
                    onClick={downloadSyntheticSample}
                  >
                    Unduh contoh CSV
                  </button>
                </div>
                <p className="help">
                  Saat run dimulai, sumber XLSX disimpan di penyimpanan privat milik akunmu. Simpan hasil lulus atau gagal sebagai versi workbook baru (Draft v2) dari halaman sesi tanpa menimpa sumber.
                </p>
              </div>
            ) : (
              <div className="field testing-source-field">
                <div className="field-label-row">
                  <label className="field-label" htmlFor="testing-existing-version">Pilih versi Test Case dari dashboard</label>
                  {selectedExisting && (
                    <span className={`capability-pill ${selectedExistingIsXlsx ? "capability-privacy" : "capability-ready"}`}>
                      {selectedExistingIsXlsx ? "Format: Workbook XLSX" : "Format: CSV"}
                    </span>
                  )}
                </div>
                {existingSources.length === 0 ? (
                  <div className="empty-inline-box">
                    <p className="empty-inline">Belum ada versi Test Case (CSV/XLSX) yang siap di dashboard. Gunakan tab Unggah File atau buat permintaan baru.</p>
                  </div>
                ) : (
                  <select
                    id="testing-existing-version"
                    className="input select"
                    value={selectedExistingKey}
                    onChange={event => handleExistingChange(event.target.value)}
                    disabled={submitting}
                  >
                    {existingSources.map(item => {
                      const fmt = isXlsxFileName(item.fileName) ? "XLSX" : "CSV";
                      return (
                        <option key={optionKey(item)} value={optionKey(item)}>
                          [{fmt}] v{item.versionNumber} · {item.fileName} ({item.isActive ? "Aktif" : "Versi lama"} · {item.documentStatus === "final" ? "Final" : "Draft"}) — {item.targetUrl}
                        </option>
                      );
                    })}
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
                placeholder="Contoh: cek halaman beranda dan navigasi setelah rilis"
                disabled={submitting}
              />
            </div>

            {previewLoading && (
              <p className="empty-inline" role="status">
                {selectedUploadIsXlsx || selectedExistingIsXlsx
                  ? "Memeriksa arsip workbook XLSX (15 kolom, tanpa eksekusi makro/formula) dan menyiapkan pratinjau…"
                  : "Memvalidasi struktur test case dan memetakan skenario untuk environment terpilih…"}
              </p>
            )}

            {workbookPreviewError && (
              <p className="banner banner-error" role="alert">
                <strong>Pratinjau workbook XLSX gagal.</strong> {workbookPreviewError}
              </p>
            )}

            {workbookPreview && (
              <div className="workbook-preview-box" role="region" aria-label="Pratinjau struktur workbook XLSX">
                <div className="preview-summary-head">
                  <div>
                    <div className="run-row-title">
                      <strong>Pratinjau struktur workbook XLSX</strong>
                      <span className="artifact-badge artifact-badge-version">
                        {workbookPreview.sourceKind === "job_version" ? "Versi dashboard XLSX" : "Unggahan XLSX"}
                      </span>
                    </div>
                    <p className="help">
                      {workbookPreview.cases.length} test case terbaca di {workbookSheetCount} sheet · SHA-256 file{" "}
                      <span className="mono">{workbookPreview.fileHash.slice(0, 12)}…</span> · Hash model{" "}
                      <span className="mono">{workbookPreview.sourceHash.slice(0, 12)}…</span>
                    </p>
                  </div>
                  <button
                    type="button"
                    className="link-button"
                    aria-expanded={showWorkbookCases}
                    onClick={() => setShowWorkbookCases(current => !current)}
                  >
                    {showWorkbookCases ? "Sembunyikan daftar workbook" : `Lihat struktur ${workbookPreview.cases.length} case`}
                  </button>
                </div>

                {workbookPreview.cases.length === 0 && (
                  <p className="preview-warning-note">
                    Tidak ada baris test case yang ditemukan di bawah header 15 kolom baris 12.
                  </p>
                )}

                {showWorkbookCases && workbookPreview.cases.length > 0 && (
                  <ul className="preview-cases-list">
                    {workbookPreview.cases.map(item => (
                      <li key={item.key} className="preview-case-item">
                        <div className="preview-case-top">
                          <div className="run-row-title">
                            <span className="artifact-badge artifact-badge-archived mono">
                              {item.sheet} · Baris {item.row}
                            </span>
                            {item.tcId ? (
                              <strong className="mono">{item.tcId}</strong>
                            ) : (
                              <span className="artifact-badge artifact-badge-draft">TC ID kosong (dipertahankan)</span>
                            )}
                            <span>{item.title}</span>
                          </div>
                          <span className="mono workbook-key-tag" title="Key pemetaan internal (sheet + baris + judul)">
                            {item.key.slice(0, 12)}…
                          </span>
                        </div>
                        {item.steps && (
                          <p className="preview-case-detail">
                            Langkah: {item.steps}
                          </p>
                        )}
                        {item.expected && (
                          <p className="preview-case-detail">
                            Expected: {item.expected}
                          </p>
                        )}
                      </li>
                    ))}
                  </ul>
                )}
              </div>
            )}

            {previewError && <p className="banner banner-error" role="alert">Pratinjau runner gagal. {previewError}</p>}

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

            {preview && preview.valid && previewDisplay && (
              <div className="preview-summary-box" data-runnable={preview.hasRunnableCases ? "true" : "false"}>
                <div className="preview-summary-head">
                  <div>
                    <strong>
                      {preview.hasRunnableCases
                        ? (previewDisplay.isXlsx ? "Workbook XLSX valid · Siap dijalankan pada runner" : "Dokumen CSV valid · Siap dijalankan")
                        : (previewDisplay.isXlsx ? "Workbook XLSX valid · Belum ada case yang bisa dijalankan pada runner saat ini" : "Dokumen CSV valid · Belum ada case yang bisa dijalankan pada runner saat ini")}
                    </strong>
                    <p className="help">
                      Target pratinjau: <strong>{preview.environmentName}</strong> · {previewDisplay.fileName} · {formatBytes(previewDisplay.sizeBytes)}
                    </p>
                  </div>
                  <button
                    type="button"
                    className="link-button"
                    aria-expanded={showCasesPreview}
                    onClick={() => setShowCasesPreview(current => !current)}
                  >
                    {showCasesPreview ? "Sembunyikan pemetaan runner" : `Lihat pemetaan ${preview.totalCases} case`}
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
                      ? `Struktur sah (${preview.totalCases} case), tetapi target "${preview.environmentName}" belum siap dipakai sehingga seluruh case ditandai Terblokir. Jalankan Cek koneksi, periksa path halaman awal dan teks harapan, lalu coba lagi.`
                      : `Struktur sah dan ${preview.totalCases} case terbaca, tetapi belum ada case yang cocok dengan skenario tetap pada environment "${preview.environmentName}" (termasuk interaksi klik yang masih diblokir). Jika tetap dijalankan, seluruh case akan tercatat Terblokir tanpa membuat draf Bug Report palsu atau menulis ke workbook hasil.`}
                  </p>
                ) : preview.blockedCount > 0 ? (
                  <p className="help">
                    {preview.mappedCount} case cocok dengan skenario tetap pada <strong>{preview.environmentName}</strong>, sedangkan {preview.blockedCount} case lainnya akan tercatat <strong>Terblokir</strong> beserta alasannya.
                  </p>
                ) : null}

                {showCasesPreview && (
                  <ul className="preview-cases-list">
                    {preview.cases.map((item: TestingPreviewCase) => {
                      const wbCase = workbookCaseByKey.get(item.caseKey);
                      return (
                        <li key={item.caseKey} className="preview-case-item" data-translation={item.translationStatus}>
                          <div className="preview-case-top">
                            <div className="run-row-title">
                              {wbCase ? (
                                <>
                                  <span className="artifact-badge artifact-badge-archived mono">{wbCase.sheet} · B{wbCase.row}</span>
                                  <strong className="mono">{wbCase.tcId || "Tanpa TC ID"}</strong>
                                  <span>— {item.title}</span>
                                </>
                              ) : (
                                <>
                                  <strong className="mono">{item.caseKey}</strong>
                                  <span>— {item.title}</span>
                                </>
                              )}
                            </div>
                            <span className={`artifact-badge ${item.translationStatus === "blocked" ? "artifact-badge-draft" : "artifact-badge-version"}`}>
                              {translationLabel[item.translationStatus]}
                            </span>
                          </div>
                          {item.actionSummary && (
                            <p className="preview-case-detail">
                              Rencana aksi: <span className="mono">{item.actionSummary}</span>
                            </p>
                          )}
                          {item.blockReason && (
                            <p className="preview-case-reason">
                              Alasan terblokir: {item.blockReason}
                            </p>
                          )}
                        </li>
                      );
                    })}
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
                    className="button button-quiet button-sm"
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
                {selectedUploadIsXlsx
                  ? <>Menyimpan workbook XLSX di penyimpanan privat milik akunmu dan membuat sesi idempoten pada <strong>{selectedEnv?.label ?? "environment terpilih"}</strong> tanpa mengubah dokumen sumber. Setelah selesai, simpan workbook hasil v2 dari halaman sesi.</>
                  : selectedExistingIsXlsx
                    ? <>Menjalankan sesi idempoten dari workbook XLSX dashboard pada <strong>{selectedEnv?.label ?? "environment terpilih"}</strong> tanpa mengubah dokumen sumber. Setelah selesai, simpan versi hasil XLSX dari halaman sesi.</>
                    : <>Menyimpan sumber immutable, membuat sesi idempoten pada <strong>{selectedEnv?.label ?? "environment terpilih"}</strong>, lalu membuka progres &amp; dokumen hasil.</>}
              </p>
              <button
                type="button"
                className="button button-primary"
                disabled={!canSubmit}
                onClick={() => void submitRun()}
              >
                <IconBolt size={15} />
                <span>
                  {submitting
                    ? (sourceKind === "uploaded_csv" ? "Mengunggah & menjalankan…" : "Menjalankan sesi…")
                    : sourceKind === "uploaded_csv" && selectedUploadIsXlsx
                      ? "Unggah & jalankan XLSX"
                      : sourceKind === "uploaded_csv"
                        ? "Unggah & jalankan CSV"
                        : selectedExistingIsXlsx
                          ? "Jalankan sesi XLSX"
                          : "Jalankan Automation"}
                </span>
              </button>
            </div>
          </section>

          <aside className="testing-sidebar" id="riwayat-sesi">
            <section className="panel" aria-labelledby="recent-runs-title">
              <div className="panel-head">
                <div>
                  <h2 id="recent-runs-title">Riwayat Sesi &amp; Hasil</h2>
                  <p className="panel-lede">{runs.length} sesi tersimpan · sumber asli tetap utuh; hasil XLSX disimpan sebagai versi baru, hasil CSV diunduh terpisah.</p>
                </div>
                <button type="button" className="button button-quiet button-sm" onClick={() => void loadAll(true)}>
                  <IconRefresh size={14} />
                  <span>Muat ulang</span>
                </button>
              </div>

              {runs.length > 0 && (
                <div className="search-input-wrap sidebar-search">
                  <IconSearch size={15} className="search-input-icon" />
                  <label className="visually-hidden" htmlFor="runs-search">Cari sesi testing</label>
                  <input
                    id="runs-search"
                    className="input search-input"
                    type="search"
                    value={runQuery}
                    onChange={event => setRunQuery(event.target.value)}
                    placeholder="Cari nama file, environment, atau status…"
                  />
                </div>
              )}

              {downloadError && <p className="banner banner-error" role="alert">{downloadError}</p>}

              {runs.length === 0 ? (
                <p className="empty-inline">Belum ada sesi Automation Testing. Mulai sesi pertama dari formulir di samping.</p>
              ) : filteredRuns.length === 0 ? (
                <p className="empty-inline">Tidak ada sesi yang cocok dengan kata kunci tersebut.</p>
              ) : (
                <ul className="runs-list">
                  {filteredRuns.map(run => {
                    const isFixtureRun = run.environment === "synthetic_fixture";
                    const envBadgeText = run.environmentName || (isFixtureRun ? "Fixture sintetis" : "Staging terdaftar");
                    const isXlsxRun = isXlsxRunEligibleForExport(run);
                    return (
                      <li className="run-row" key={run.runId}>
                        <div className="run-row-main">
                          <div className="run-row-title">
                            <strong className="mono">#{shortId(run.runId)}</strong>
                            <StatusChip tone={runStatusTone[run.status]}>{runStatusLabel[run.status]}</StatusChip>
                            <span className={`artifact-badge ${isFixtureRun ? "artifact-badge-draft" : "artifact-badge-version"}`}>
                              {envBadgeText}
                            </span>
                            {isXlsxRun && (
                              <span className="artifact-badge artifact-badge-final">XLSX</span>
                            )}
                          </div>
                          <p className="run-row-meta">
                            {run.sourceKind === "job_version" ? `Versi dashboard v${run.versionNumber}` : isXlsxRun ? "XLSX unggahan" : "CSV unggahan"} · {run.fileName} · {formatDateTime(run.createdAt)}
                          </p>
                          <div className="run-counts">
                            <span className="count-pill count-passed">Lulus: {run.counts.passed}</span>
                            <span className="count-pill count-failed">Gagal: {run.counts.failed}</span>
                            <span className="count-pill count-blocked">Terblokir: {run.counts.blocked}</span>
                            <span className="count-pill count-skipped">Dilewati: {run.counts.skipped}</span>
                          </div>
                        </div>
                        <div className="run-row-actions">
                          <Link className="button button-primary button-sm" href={`/testing/${run.runId}`}>
                            {isXlsxRun && run.status === "completed" ? "Buka & ekspor XLSX" : "Buka sesi"}
                          </Link>
                          {!isXlsxRun && run.status === "completed" && (
                            <button
                              type="button"
                              className="button button-quiet button-sm"
                              disabled={downloadingId !== null}
                              onClick={() => void downloadRunCsv(run)}
                            >
                              <IconDownload size={14} />
                              <span>{downloadingId === run.runId ? "Mengunduh…" : "Unduh hasil (.csv)"}</span>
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
                  <p className="panel-lede">Hanya kegagalan assertion berbukti yang membuat draf; pengulangan menautkan sesi tanpa duplikasi.</p>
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
    </DashboardShell>
  );
}
