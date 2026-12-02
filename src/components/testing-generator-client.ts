/**
 * Frontend client helpers & contract types for:
 * - POST /api/v1/requirements (multipart single `file`, PDF/DOCX <= 3 MiB, owner-scoped private storage; needs migration 013)
 * - POST /api/v1/generator/workbooks (JSON strict + Idempotency-Key UUID, deterministic rule-based local generator;
 *   initial deliverable local path without webhook dispatch needs migration 014)
 *
 * Strictly mirrors src/server/requirements.ts, src/server/requirement-text.ts,
 * src/server/testing-generator.ts, src/server/artifacts.ts, and src/server/api.ts.
 */

import { HttpError } from "./api-client";

export const REQUIREMENT_MAX_BYTES = 3 * 1024 * 1024; // 3 MiB — matches src/server/requirements.ts
export const PROJECT_NAME_MAX_LENGTH = 120;

export const REQUIREMENT_MIME_BY_EXT = {
  pdf: "application/pdf",
  docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
} as const;

export type RequirementExtension = keyof typeof REQUIREMENT_MIME_BY_EXT;
export type GeneratorProductType = "dashboard" | "landing_page";

export type UploadedRequirementResponse = {
  fileId: string;
  fileName: string;
  sizeBytes: number;
  sha256: string;
  processingStatus: "not_processed";
};

export type GenerateWorkbookPayload = {
  jobId: string;
  deliverableId: string;
  productType: GeneratorProductType;
  projectName?: string;
  requirementFileId?: string;
};

export type GeneratorMetadata = {
  engine: "rule_based_local";
  aiProvider: "none";
  productType: GeneratorProductType;
  caseCount: number;
  excludedByProhibitions: number;
  requirement:
    | { used: true; format: "docx" | "pdf"; statements: number }
    | { used: false };
  notes: string[];
};

export type RawGeneratedWorkbookResponse = {
  replay: boolean;
  mode: "new_version" | "initial_deliverable";
  version?: {
    versionId?: string;
    version_id?: string;
    versionNumber?: number;
    version_number?: number;
    fileName?: string;
    file_name?: string;
    sizeBytes?: number;
    size_bytes?: number;
    sha256?: string;
    documentStatus?: "draft" | "final";
    downloadUrl?: string;
  };
  deliverable?: {
    deliverableId: string;
    fileName?: string | null;
    sizeBytes?: number | null;
    sha256?: string | null;
    downloadUrl?: string | null;
    activeVersionNumber?: number | null;
    documentStatus?: "draft" | "final" | null;
  };
  generation?: GeneratorMetadata;
};

export type NormalizedGeneratedWorkbook = {
  replay: boolean;
  mode: "new_version" | "initial_deliverable";
  versionId: string | null;
  versionNumber: number | null;
  fileName: string | null;
  sizeBytes: number | null;
  sha256: string | null;
  documentStatus: "draft" | "final" | null;
  downloadUrl: string | null;
  generation: GeneratorMetadata | null;
};

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export function isValidUuid(value: string | null | undefined): value is string {
  return Boolean(value && UUID_PATTERN.test(value.trim()));
}

export function detectRequirementExtension(fileName: string): RequirementExtension | null {
  const lower = fileName.trim().toLowerCase();
  if (lower.endsWith(".docx")) return "docx";
  if (lower.endsWith(".pdf")) return "pdf";
  return null;
}

export type RequirementUploadCheck =
  | { ok: true; extension: RequirementExtension; warning: string | null }
  | { ok: false; message: string };

export function validateRequirementUploadCandidate(file: {
  name: string;
  size: number;
  type: string;
}): RequirementUploadCheck {
  const name = file.name.trim();
  if (!name || name.length > 120 || /[\/\\\u0000-\u001f\u007f]/u.test(name)) {
    return {
      ok: false,
      message: "Nama file requirement tidak valid (maks. 120 karakter, tanpa slash atau karakter kontrol).",
    };
  }
  const extension = detectRequirementExtension(name);
  if (!extension) {
    return {
      ok: false,
      message: "Hanya dokumen .pdf atau .docx yang diterima endpoint requirement.",
    };
  }
  if (file.size <= 0) {
    return { ok: false, message: "File requirement kosong." };
  }
  if (file.size > REQUIREMENT_MAX_BYTES) {
    return { ok: false, message: "Ukuran file melebihi batas maksimal 3 MiB." };
  }
  const expectedMime = REQUIREMENT_MIME_BY_EXT[extension];
  if (file.type && file.type !== expectedMime) {
    return {
      ok: false,
      message: `Tipe file (${file.type}) tidak sesuai dengan ekstensi .${extension}.`,
    };
  }
  const warning = extension === "pdf"
    ? "PDF diekstrak lokal khusus teks (maks. 40 halaman, 60.000 karakter, 10 detik, tanpa AI eksternal). PDF hasil scan/gambar tanpa teks (OCR tidak tersedia) atau terenkripsi akan ditolak saat generate."
    : null;
  return { ok: true, extension, warning };
}

export function buildRequirementUploadForm(file: File): FormData {
  // Backend requires strictly ONE field named `file` with exact MIME matching extension.
  const extension = detectRequirementExtension(file.name);
  const uploadFile = extension && !file.type
    ? new File([file], file.name, { type: REQUIREMENT_MIME_BY_EXT[extension] })
    : file;
  const form = new FormData();
  form.append("file", uploadFile, uploadFile.name);
  return form;
}

export function buildGenerateWorkbookRequest(
  input: GenerateWorkbookPayload,
  idempotencyKey: string,
) {
  const bodyObj: Record<string, string> = {
    jobId: input.jobId,
    deliverableId: input.deliverableId,
    productType: input.productType,
  };
  const trimmedName = input.projectName?.trim() ?? "";
  if (trimmedName) {
    bodyObj.projectName = trimmedName.slice(0, PROJECT_NAME_MAX_LENGTH);
  }
  const trimmedReqId = input.requirementFileId?.trim() ?? "";
  if (trimmedReqId) {
    bodyObj.requirementFileId = trimmedReqId;
  }
  return {
    path: "/generator/workbooks",
    method: "POST" as const,
    headers: {
      "Content-Type": "application/json",
      "Idempotency-Key": idempotencyKey,
    },
    body: JSON.stringify(bodyObj),
  };
}

export function safeInternalDownloadPath(candidate: string | null | undefined): string | null {
  if (candidate && candidate.startsWith("/api/v1/") && !candidate.startsWith("//")) {
    return candidate;
  }
  return null;
}

export function normalizeGeneratedWorkbookResult(
  raw: RawGeneratedWorkbookResponse,
): NormalizedGeneratedWorkbook {
  if (raw.mode === "new_version" && raw.version) {
    const v = raw.version;
    return {
      replay: Boolean(raw.replay),
      mode: "new_version",
      versionId: v.versionId ?? v.version_id ?? null,
      versionNumber: v.versionNumber ?? v.version_number ?? null,
      fileName: v.fileName ?? v.file_name ?? null,
      sizeBytes: v.sizeBytes ?? v.size_bytes ?? null,
      sha256: v.sha256 ?? null,
      documentStatus: v.documentStatus ?? "draft",
      downloadUrl: safeInternalDownloadPath(v.downloadUrl),
      generation: raw.generation ?? null,
    };
  }
  const d = raw.deliverable;
  return {
    replay: Boolean(raw.replay),
    mode: "initial_deliverable",
    versionId: null,
    versionNumber: d?.activeVersionNumber ?? null,
    fileName: d?.fileName ?? null,
    sizeBytes: d?.sizeBytes ?? null,
    sha256: d?.sha256 ?? null,
    documentStatus: d?.documentStatus ?? "draft",
    downloadUrl: safeInternalDownloadPath(d?.downloadUrl),
    generation: raw.generation ?? null,
  };
}

export function explainRequirementError(caught: unknown, fallback: string): string {
  if (!(caught instanceof HttpError)) return fallback;
  switch (caught.code) {
    case "INVALID_FILE":
      return "File ditolak server: pastikan ekstensi .pdf/.docx, MIME sesuai, nama file valid, dan isi file cocok dengan tanda awal dokumen.";
    case "FILE_TOO_LARGE":
      return "Ukuran file requirement melebihi batas maksimal 3 MiB.";
    case "REQUIREMENT_UPLOAD_FAILED":
      return "Penyimpanan requirement gagal di server. Pastikan migrasi 013 (bucket privat qa-requirements) sudah diterapkan dan diverifikasi pada Supabase.";
    default:
      return fallback;
  }
}

export function explainGeneratorError(caught: unknown, fallback: string): string {
  if (!(caught instanceof HttpError)) return fallback;
  switch (caught.code) {
    case "ARTIFACT_CONFLICT":
      return "Deliverable awal sudah direservasi atau diisi oleh jalur lain. Muat ulang halaman detail untuk memeriksa status terbaru.";
    case "IDEMPOTENCY_CONFLICT":
      return "Idempotency-Key yang sama sudah digunakan untuk payload, job, atau deliverable berbeda. Ubah input atau buat percobaan baru.";
    case "ARTIFACT_STORAGE_UNAVAILABLE":
      return "Objek file lokal belum siap di Storage. Coba ulang dengan Idempotency-Key dan payload yang sama, serta pastikan migrasi 014 sudah diterapkan.";
    case "ARTIFACT_NOT_FOUND":
      return "Deliverable Test Case tidak ditemukan pada permintaan ini.";
    case "REQUEST_NOT_FOUND":
      return "Data permintaan terstruktur untuk job ini tidak tersedia sehingga generator tidak memiliki input.";
    case "REQUIREMENT_NOT_FOUND":
      return "File requirement tidak ditemukan pada penyimpanan privat pemilik.";
    case "REQUIREMENT_UNREADABLE": {
      const detail = caught.message?.trim();
      return detail
        ? `${detail} (Pastikan PDF bukan hasil scan tanpa teks/OCR, tidak terenkripsi, maks. 40 halaman/60.000 karakter/10 dtk, atau DOCX memiliki teks pada word/document.xml.)`
        : "Dokumen requirement (PDF/DOCX) tidak dapat dibaca secara lokal. Pastikan bukan PDF scan tanpa teks (OCR tidak tersedia), tidak terenkripsi, dan berada dalam batas pemrosesan.";
    }
    case "REQUIREMENT_UNSAFE":
      return "Dokumen requirement ditolak pemeriksa keamanan (terdeteksi DOCTYPE, makro, embedding, atau konten aktif/eksternal).";
    case "GENERATION_NO_CASES":
      return "Tidak ada test case yang tersisa setelah menerapkan filter larangan pengujian. Periksa kembali URL cakupan, kriteria, atau daftar larangan.";
    case "GENERATED_WORKBOOK_INVALID":
      return "Workbook hasil generator gagal lolos pemeriksaan internal arsip/pratinjau sebelum disimpan.";
    default:
      return fallback;
  }
}

export type JobNextStepMode =
  | "none"
  | "ready_local"
  | "partial_local_or_dispatch"
  | "generate_or_dispatch"
  | "dispatch_only";

export type JobDeliveryGuidance = {
  mode: JobNextStepMode;
  showDispatchCta: boolean;
  deliverablesLede: string;
};

/**
 * Resolves the Job Detail next-step banner and deliverable lede truthfully when
 * `deliveryStatus === "not_sent"`. Local workbook generation (`uploadLocalArtifact`)
 * intentionally keeps `qa_jobs.delivery_status` as `"not_sent"` without dispatching
 * to the external QA webhook, so UI guidance must inspect `ready`/`total` rather than
 * prompting to send to QA after all deliverables are already ready locally.
 */
export function resolveJobDeliveryGuidance(input: {
  deliveryStatus: string;
  ready: number;
  total: number;
  legacy: boolean;
  hasTestCaseDeliverable: boolean;
}): JobDeliveryGuidance {
  const { deliveryStatus, ready, total, legacy, hasTestCaseDeliverable } = input;
  const allReady = total > 0 && ready >= total;

  let deliverablesLede: string;
  if (total > 0) {
    if (deliveryStatus === "not_sent") {
      if (allReady) {
        deliverablesLede = `${ready} dari ${total} dokumen siap diunduh (disusun lokal, tanpa pengiriman ke agent QA)`;
      } else if (ready > 0) {
        deliverablesLede = `${ready} dari ${total} dokumen siap diunduh · ${total - ready} deliverable lain belum dibuat`;
      } else {
        deliverablesLede = hasTestCaseDeliverable
          ? `${total} deliverable belum dibuat — susun workbook lokal di bawah atau kirim ke agent QA`
          : `${total} deliverable menunggu dikirim ke agent QA`;
      }
    } else {
      deliverablesLede = `${ready} dari ${total} dokumen siap diunduh`;
    }
  } else {
    deliverablesLede = legacy
      ? "Permintaan ini tidak memiliki daftar file deliverable."
      : "Daftar hasil belum tersedia.";
  }

  if (deliveryStatus !== "not_sent") {
    return { mode: "none", showDispatchCta: false, deliverablesLede };
  }
  if (allReady) {
    return { mode: "ready_local", showDispatchCta: false, deliverablesLede };
  }
  if (ready > 0) {
    return { mode: "partial_local_or_dispatch", showDispatchCta: true, deliverablesLede };
  }
  if (hasTestCaseDeliverable) {
    return { mode: "generate_or_dispatch", showDispatchCta: true, deliverablesLede };
  }
  return { mode: "dispatch_only", showDispatchCta: true, deliverablesLede };
}
