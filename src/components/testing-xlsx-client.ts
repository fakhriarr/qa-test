/**
 * Frontend client helpers & contract types for backend XLSX workbook preview,
 * dashboard job_version & private uploaded_xlsx runs, and versioned XLSX result export/download.
 *
 * Strictly matches actual routes in src/server/api.ts, src/server/testing.ts, and src/server/testing-xlsx-export.ts:
 * - POST /api/v1/testing/workbooks/preview (multipart single `file` .xlsx <= 3 MiB, or JSON job_version)
 * - POST /api/v1/testing/preview (multipart `file` .xlsx/.csv + optional `environmentId`, or JSON job_version)
 * - POST /api/v1/testing/runs (multipart `file` .xlsx/.csv + optional `environmentId`, `note`, `selectedCases`, Idempotency-Key; or JSON job_version)
 * - GET  /api/v1/testing/runs/{runId}/source.xlsx (downloads hash-verified private uploaded XLSX source)
 * - POST /api/v1/testing/runs/{runId}/export.xlsx (empty body; creates/replays new draft result workbook)
 * - GET  /api/v1/testing/runs/{runId}/export.xlsx (downloads exported XLSX result version)
 */

import { automationOptions, type AutomationOptions } from "@/contracts/automation";
import type { TestingRun } from "@/contracts/testing";
import { HttpError } from "./api-client";

export const TESTING_XLSX_MAX_BYTES = 3 * 1024 * 1024; // 3 MiB — matches src/server/testing-xlsx.ts

export type ExecutionModeChoice = "openbot_playwright" | "synthetic_fixture";
export type AutomationEnvironmentChoice = AutomationOptions["environment"];
export type AutomationSecurityModeChoice = AutomationOptions["securityPolicy"]["mode"];

export type AutomationSelectedCaseInput = {
  caseKey: string;
  skip?: boolean;
};

export type AutomationOptionsFormInput = {
  environment: AutomationEnvironmentChoice;
  targetUrl: string;
  scopeUrlsText: string;
  prohibitions: string;
  securityMode: AutomationSecurityModeChoice;
  allowFormSubmit: boolean;
};

export type RetryAutomationRunResponse = {
  run: TestingRun;
  deliveryStatus?: TestingRun["deliveryStatus"];
};

export type PromoteAutomationWorkbookResponse = {
  versionId: string;
  replay: boolean;
};

export type WorkbookPreviewCase = {
  key: string;
  sheet: string;
  row: number;
  tcId: string;
  title: string;
  steps: string;
  expected: string;
};

export type WorkbookPreviewResponse = {
  fileHash: string;
  sourceHash: string;
  cases: WorkbookPreviewCase[];
  sourceKind?: "job_version";
  jobId?: string;
  deliverableId?: string;
  versionId?: string;
};

export type ExportedXlsxVersion = {
  jobId: string | null;
  deliverableId: string | null;
  runId: string;
  versionId: string;
  versionNumber: number;
  fileName: string;
  sizeBytes: number;
  sha256: string;
  documentStatus: "draft" | "final";
  readyAt?: string;
  downloadUrl: string;
  runDownloadUrl: string;
};

export type ExportTestingRunXlsxResponse = {
  version: ExportedXlsxVersion;
  replay: boolean;
};

export type WorkbookJobVersionSource = {
  jobId: string;
  deliverableId: string;
  versionId: string;
};

export type RunnerPreviewDisplay = {
  isXlsx: boolean;
  fileName: string;
  sizeBytes: number;
};

/**
 * Resolves the display fileName, sizeBytes, and format flag for the runner preview card.
 * Uses the selected dashboard version's original XLSX metadata ONLY when the preview itself
 * is `job_version` (backend projects dashboard XLSX to internal CSV for runner preview).
 * Uploaded XLSX and uploaded CSV previews always use the preview response's own metadata,
 * preventing previously selected dashboard versions from leaking into upload previews.
 */
export function resolveRunnerPreviewDisplay(
  preview: { sourceKind: string; fileName: string; sizeBytes: number },
  selectedExisting: { fileName: string; sizeBytes: number } | null,
): RunnerPreviewDisplay {
  if (preview.sourceKind === "job_version" && selectedExisting && isXlsxFileName(selectedExisting.fileName)) {
    return {
      isXlsx: true,
      fileName: selectedExisting.fileName,
      sizeBytes: selectedExisting.sizeBytes,
    };
  }
  return {
    isXlsx: preview.sourceKind === "uploaded_xlsx" || isXlsxFileName(preview.fileName),
    fileName: preview.fileName,
    sizeBytes: preview.sizeBytes,
  };
}

export function isXlsxFileName(fileName: string | null | undefined): boolean {
  return Boolean(fileName && fileName.trim().toLowerCase().endsWith(".xlsx"));
}

export function isLegacyXlsFileName(fileName: string | null | undefined): boolean {
  return Boolean(fileName && fileName.trim().toLowerCase().endsWith(".xls"));
}

export function isXlsxRunEligibleForExport(run: {
  sourceKind: string;
  fileName: string;
  jobId: string | null;
  deliverableId: string | null;
  versionId: string | null;
}): boolean {
  if (!isXlsxFileName(run.fileName)) return false;
  if (run.sourceKind === "uploaded_xlsx") return true;
  return Boolean(
    run.sourceKind === "job_version" &&
    run.jobId &&
    run.deliverableId &&
    run.versionId,
  );
}

export function buildWorkbookJobVersionPreviewRequest(source: WorkbookJobVersionSource) {
  return {
    path: "/testing/workbooks/preview",
    method: "POST" as const,
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      sourceKind: "job_version" as const,
      jobId: source.jobId,
      deliverableId: source.deliverableId,
      versionId: source.versionId,
    }),
  };
}

export function buildWorkbookUploadPreviewForm(file: File): FormData {
  // Backend requires strictly ONE field named `file` ending with .xlsx.
  const form = new FormData();
  form.append("file", file, file.name);
  return form;
}

export function buildUploadedXlsxPreviewForm(file: File, environmentId?: string): FormData {
  const form = new FormData();
  form.append("file", file, file.name);
  if (environmentId) form.append("environmentId", environmentId);
  return form;
}

export function buildUploadedXlsxRunForm(file: File, environmentId: string, note?: string): FormData {
  const form = new FormData();
  form.append("file", file, file.name);
  form.append("environmentId", environmentId);
  if (note && note.trim()) form.append("note", note.trim());
  return form;
}

export function uploadedXlsxSourceDownloadPath(runId: string): string {
  return `/api/v1/testing/runs/${encodeURIComponent(runId)}/source.xlsx`;
}

export function buildExportRunXlsxRequest(runId: string) {
  // Backend asserts empty body (no Content-Length / no JSON payload) on POST export.xlsx.
  return {
    path: `/testing/runs/${encodeURIComponent(runId)}/export.xlsx`,
    method: "POST" as const,
  };
}

export function exportRunXlsxDownloadPath(runId: string, candidate?: string | null): string {
  if (candidate && candidate.startsWith("/api/v1/") && !candidate.startsWith("//")) {
    return candidate;
  }
  return `/api/v1/testing/runs/${encodeURIComponent(runId)}/export.xlsx`;
}

export function exportedXlsxFileName(sourceFileName: string, runId: string): string {
  const base = sourceFileName.replace(/\.xlsx$/iu, "").replace(/[^A-Za-z0-9._-]+/gu, "_").slice(0, 90) || "testing";
  return `${base}_tested_${runId.slice(0, 8)}.xlsx`;
}

export function explainXlsxError(caught: unknown, fallback: string): string {
  if (!(caught instanceof HttpError)) return fallback;
  switch (caught.code) {
    case "INVALID_WORKBOOK":
      return "Workbook XLSX ditolak oleh pemeriksa backend. Pastikan file memakai struktur 15 kolom pada baris 12, tanpa formula aktif, makro, tautan eksternal, atau tipe sel yang belum didukung.";
    case "INVALID_FILE":
      return caught.message || "File harus berupa workbook Test Case .xlsx yang valid.";
    case "BODY_TOO_LARGE":
      return "Ukuran workbook XLSX melebihi batas maksimal 3 MiB.";
    case "RUN_NOT_COMPLETED":
      return "Sesi pengujian belum selesai. Tunggu hingga status Selesai sebelum menyimpan versi hasil XLSX.";
    case "NO_EXECUTED_RESULTS":
      return "Belum ada case berstatus Lulus atau Gagal dengan hasil aktual untuk ditulis ke workbook XLSX. Case Terblokir/Dilewati tidak ditulis ke file hasil.";
    case "WORKBOOK_STORAGE_UNAVAILABLE":
      return "Penyimpanan workbook privat belum tersedia (memerlukan migrasi 015_uploaded_testing_workbooks.sql pada database & Storage). Periksa kesiapan migrasi atau coba kembali.";
    case "CSV_SOURCE_UNAVAILABLE":
      return "Sumber sesi ini adalah workbook XLSX; ekspor CSV tidak tersedia. Gunakan ekspor workbook XLSX versi baru atau unduh sumber asli .xlsx.";
    case "SOURCE_CHANGED":
      return "Hash workbook sumber tidak lagi cocok dengan sesi ini, sehingga ekspor XLSX dibatalkan untuk menjaga integritas data.";
    case "XLSX_SOURCE_UNAVAILABLE":
      return "Ekspor XLSX tersedia untuk sesi dari unggahan atau versi dashboard Test Case .xlsx.";
    case "XLSX_RESULT_REJECTED":
      return "Hasil tidak dapat ditulis ke workbook XLSX (sel ACTUAL RESULT/STATUS pada sumber sudah terisi atau struktur workbook tidak didukung).";
    case "RESULT_VERSION_NOT_FOUND":
      return "Versi hasil XLSX belum dibuat untuk sesi ini. Klik Simpan versi hasil XLSX terlebih dahulu.";
    default:
      return fallback;
  }
}

export function safeEvidenceUrl(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  if (!trimmed || /[\u0000-\u001f\u007f]/u.test(trimmed)) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
    if (parsed.username || parsed.password) return null;
    return parsed.toString();
  } catch {
    return null;
  }
}

export function parseScopeUrlsText(raw: string, fallbackTargetUrl: string): string[] {
  const lines = raw
    .split(/[\r\n,]+/u)
    .map(item => item.trim())
    .filter(Boolean);
  if (lines.length > 0) return Array.from(new Set(lines));
  const target = fallbackTargetUrl.trim();
  return target ? [target] : [];
}

export function validateAutomationOptionsInput(
  input: AutomationOptionsFormInput,
): { ok: true; options: AutomationOptions } | { ok: false; message: string } {
  const targetUrl = input.targetUrl.trim();
  if (!targetUrl) {
    return { ok: false, message: "Target URL HTTPS wajib diisi untuk mode Playwright via OpenBot." };
  }
  const scopeUrls = parseScopeUrlsText(input.scopeUrlsText, targetUrl);
  const securityPolicy = input.environment === "production"
    ? { mode: "readonly" as const, allowFormSubmit: false }
    : { mode: input.securityMode, allowFormSubmit: input.allowFormSubmit };

  const parsed = automationOptions.safeParse({
    environment: input.environment,
    targetUrl,
    scopeUrls,
    prohibitions: input.prohibitions.trim(),
    securityPolicy,
  });

  if (!parsed.success) {
    const firstIssue = parsed.error.issues[0];
    if (firstIssue?.path[0] === "targetUrl") {
      return { ok: false, message: "Target URL harus berupa URL HTTPS publik yang valid (contoh: https://staging.contoh.com)." };
    }
    if (firstIssue?.path[0] === "scopeUrls") {
      return { ok: false, message: "Setiap Scope URL harus berupa URL HTTPS yang valid dan berada pada satu origin yang sama dengan Target URL." };
    }
    return { ok: false, message: firstIssue?.message || "Konfigurasi Automation Playwright belum valid." };
  }
  return { ok: true, options: parsed.data };
}

export function buildAutomationJobVersionRunRequest(input: {
  jobId: string;
  deliverableId: string;
  versionId: string;
  options: AutomationOptions;
  selectedCases?: AutomationSelectedCaseInput[];
  note?: string;
}) {
  const payload: {
    sourceKind: "job_version";
    mode: "openbot_playwright";
    jobId: string;
    deliverableId: string;
    versionId: string;
    options: AutomationOptions;
    selectedCases?: AutomationSelectedCaseInput[];
    note?: string;
  } = {
    sourceKind: "job_version",
    mode: "openbot_playwright",
    jobId: input.jobId,
    deliverableId: input.deliverableId,
    versionId: input.versionId,
    options: input.options,
  };
  if (input.selectedCases && input.selectedCases.length > 0) {
    payload.selectedCases = input.selectedCases.map(item => ({
      caseKey: item.caseKey,
      skip: Boolean(item.skip),
    }));
  }
  if (input.note && input.note.trim()) {
    payload.note = input.note.trim();
  }
  return {
    path: "/testing/automation/runs",
    method: "POST" as const,
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
  };
}

export function buildAutomationUploadRunForm(input: {
  file: File;
  options: AutomationOptions;
  selectedCases?: AutomationSelectedCaseInput[];
  note?: string;
}): FormData {
  const form = new FormData();
  form.append("file", input.file, input.file.name);
  form.append("mode", "openbot_playwright");
  form.append("options", JSON.stringify(input.options));
  if (input.selectedCases && input.selectedCases.length > 0) {
    form.append(
      "selectedCases",
      JSON.stringify(
        input.selectedCases.map(item => ({
          caseKey: item.caseKey,
          skip: Boolean(item.skip),
        })),
      ),
    );
  }
  if (input.note && input.note.trim()) {
    form.append("note", input.note.trim());
  }
  return form;
}

export function buildRetryAutomationRunRequest(runId: string) {
  return {
    path: `/testing/runs/${encodeURIComponent(runId)}/retry`,
    method: "POST" as const,
  };
}

export function automationUpdatedWorkbookDownloadPath(runId: string): string {
  return `/api/v1/testing/runs/${encodeURIComponent(runId)}/artifacts/updated-workbook`;
}

export function automationPlaywrightBundleDownloadPath(runId: string): string {
  return `/api/v1/testing/runs/${encodeURIComponent(runId)}/artifacts/playwright-bundle`;
}

export function buildPromoteAutomationWorkbookRequest(runId: string) {
  return {
    path: `/testing/runs/${encodeURIComponent(runId)}/artifacts/updated-workbook/promote`,
    method: "POST" as const,
  };
}

export function parseContentDispositionFileName(header: string | null | undefined): string | null {
  if (!header) return null;
  const quoted = header.match(/filename="([^"]+)"/iu)?.[1];
  const bare = header.match(/filename=([^;\s]+)/iu)?.[1];
  const candidate = (quoted ?? bare ?? "").trim();
  if (!candidate) return null;
  const sanitized = candidate.replace(/[\\/]/gu, "_").replace(/[\u0000-\u001f\u007f]/gu, "").trim();
  return sanitized || null;
}

export async function downloadAutomationArtifactFile(
  path: string,
  fallbackFileName: string,
  signal: AbortSignal,
): Promise<string> {
  const response = await fetch(path, {
    credentials: "same-origin",
    cache: "no-store",
    redirect: "error",
    signal,
  });
  if (!response.ok) {
    const body = await response.json().catch(() => null) as { error?: { code?: string; message?: string; requestId?: string } } | null;
    const fault = body?.error;
    throw new HttpError(
      response.status,
      fault?.code ?? "HTTP_ERROR",
      fault?.message ?? `Unduhan artefak gagal (${response.status}).`,
      fault?.requestId,
    );
  }
  const disposition = response.headers.get("content-disposition");
  if (!disposition?.startsWith("attachment;")) {
    throw new HttpError(response.status, "INVALID_DOWNLOAD", "Server tidak mengembalikan file unduhan.");
  }
  const resolvedName = parseContentDispositionFileName(disposition) ?? fallbackFileName;
  const blob = await response.blob();
  if (signal.aborted) return resolvedName;
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = resolvedName;
  document.body.append(link);
  link.click();
  link.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 30_000);
  return resolvedName;
}

export function explainAutomationError(caught: unknown, fallback: string): string {
  if (!(caught instanceof HttpError)) return fallback;
  switch (caught.code) {
    case "ARTIFACT_NOT_FOUND":
      return "Artefak hasil belum tersedia atau belum diunggah oleh agent OpenBot.";
    case "RUNNER_UNAVAILABLE":
      return "Layanan runner Automation belum tersedia pada konfigurasi server saat ini.";
    case "INVALID_REQUEST":
      return caught.message || "Permintaan Automation tidak valid. Periksa URL target, cakupan, dan opsi keamanan.";
    default:
      return explainXlsxError(caught, fallback);
  }
}
