/**
 * Pure frontend helpers for real-data KPI aggregation, timeline sparklines,
 * optional requirement file validation (PDF/DOCX, client-side only until backend ready),
 * and workbook format capability checks.
 *
 * No fabricated metrics or network calls live here.
 */

export const REQUIREMENT_FILE_MAX_BYTES = 3 * 1024 * 1024; // 3 MiB — diselaraskan dengan batas POST /api/v1/requirements
export const REQUIREMENT_ALLOWED_EXTENSIONS = [".pdf", ".docx"] as const;

export type RequirementFileCandidate = {
  name: string;
  size: number;
  type: string;
};

export type RequirementFileValidation =
  | { ok: true; extension: ".pdf" | ".docx"; file: RequirementFileCandidate }
  | { ok: false; message: string };

export function validateRequirementFile(file: RequirementFileCandidate): RequirementFileValidation {
  const trimmedName = file.name.trim();
  const lower = trimmedName.toLowerCase();
  const ext = lower.endsWith(".pdf") ? ".pdf" : lower.endsWith(".docx") ? ".docx" : null;
  if (!ext) {
    return {
      ok: false,
      message: "Format requirement belum didukung. Pilih dokumen PDF (.pdf) atau Word (.docx).",
    };
  }
  if (file.size <= 0) {
    return {
      ok: false,
      message: "File requirement kosong. Pilih dokumen PDF atau DOCX yang berisi konten.",
    };
  }
  if (file.size > REQUIREMENT_FILE_MAX_BYTES) {
    return {
      ok: false,
      message: "Ukuran file melebihi batas maksimal 3 MiB. Gunakan dokumen yang lebih ringkas.",
    };
  }
  return { ok: true, extension: ext, file };
}

export function isUnsupportedXlsxUpload(fileName: string): boolean {
  const lower = fileName.trim().toLowerCase();
  return lower.endsWith(".xlsx") || lower.endsWith(".xls");
}

export function formatSharePercent(part: number, total: number): string {
  if (total <= 0 || part <= 0) return "0%";
  return `${Math.round((part / total) * 100)}%`;
}

/**
 * Generates deterministic 7-bucket SVG coordinates strictly from real
 * record timestamps. When there are no valid timestamps, returns a flat zero line
 * so the UI never fabricates visual trends.
 */
export function buildRealSparklinePoints(
  timestamps: ReadonlyArray<string | null | undefined>,
  width = 84,
  height = 30,
  buckets = 7,
): { points: string; counts: number[]; hasData: boolean; linePath: string; areaPath: string } {
  const parsed = timestamps
    .map(value => (value ? Date.parse(value) : Number.NaN))
    .filter(value => Number.isFinite(value));

  const counts = new Array<number>(buckets).fill(0);
  const hasData = parsed.length > 0;
  if (hasData) {
    const maxTs = Math.max(...parsed);
    const minTs = Math.min(...parsed);
    const span = Math.max(maxTs - minTs, 1);

    if (maxTs === minTs) {
      counts[buckets - 1] = parsed.length;
    } else {
      for (const ts of parsed) {
        const ratio = (ts - minTs) / span;
        const bucket = Math.min(buckets - 1, Math.floor(ratio * buckets));
        counts[bucket] += 1;
      }
    }
  }

  const peak = Math.max(...counts, 1);
  const padY = 4;
  const usableHeight = Math.max(height - padY * 2, 4);
  const coordinates = counts.map((count, idx) => {
    const x = buckets === 1 ? width / 2 : (idx / (buckets - 1)) * width;
    const y = height - padY - (count / peak) * usableHeight;
    return { x, y };
  });

  const points = coordinates.map(({ x, y }) => `${x.toFixed(1)},${y.toFixed(1)}`).join(" ");
  const first = coordinates[0];
  const last = coordinates.at(-1);
  if (!first || !last) return { points, counts, hasData, linePath: "", areaPath: "" };

  let linePath = `M ${first.x} ${first.y.toFixed(1)}`;
  for (let index = 1; index < coordinates.length; index += 1) {
    const previous = coordinates[index - 1];
    const current = coordinates[index];
    // Keep the curve between each pair of bucket values so it cannot overshoot.
    const middle = ((previous.x + current.x) / 2).toFixed(1);
    linePath += ` C ${middle} ${previous.y.toFixed(1)}, ${middle} ${current.y.toFixed(1)}, ${current.x.toFixed(1)} ${current.y.toFixed(1)}`;
  }
  const areaPath = hasData ? `${linePath} L ${last.x} ${height} H ${first.x} Z` : "";
  return { points, counts, hasData, linePath, areaPath };
}

/**
 * Proposed backend contracts required to complete full PDF/DOCX requirement upload,
 * XLSX workbook generation/update, and phase-1 automation actions (read page,
 * check text, click button — no form submission).
 */
export const PROPOSED_BACKEND_CONTRACTS = {
  requirementUpload: {
    endpoint: "POST /api/v1/requirements",
    contentType: "multipart/form-data",
    acceptedFormats: [".pdf", ".docx"],
    privacyRule: "Owner-scoped private storage; content must never be sent to external AI providers.",
    requestLinkField: "requirementFileId?: string",
  },
  xlsxGenerateOutput: {
    deliverableKind: "test_case",
    targetExtension: ".xlsx",
    currentExtension: ".csv",
    templateStatus: "Pending confirmed Excel template columns from owner / QA standard.",
  },
  automationWorkbookUpdate: {
    supportedInputs: ["job_version (.xlsx/.csv)", "uploaded_workbook (.xlsx/.csv)"],
    phase1Actions: ["read_page", "assert_text", "click_button"],
    excludedActions: ["form_submit", "login_mutation", "arbitrary_code_execution"],
    outputRule: "Create immutable new workbook version with per-case status/actual/evidence; never overwrite original source.",
  },
} as const;
