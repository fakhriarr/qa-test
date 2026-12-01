import "./only";
import { createHash } from "node:crypto";
import {
  STRUCTURED_SCENARIO_ID,
  SYNTHETIC_ENVIRONMENT_ID,
  TESTING_MAX_CASES_PER_RUN,
  type AutomationQaStructuredResult,
  type CsvValidationError,
  type RegisteredTestEnvironment,
  type TestingCsvPreviewResponse,
  type TestingPreviewCase,
  type TestingSourceKind,
} from "../contracts/testing";
import {
  getApprovedScenario,
  listApprovedScenarios,
} from "./test-scenarios";
import {
  getApprovedStagingScenario,
  listApprovedStagingScenarios,
} from "./testing-staging";
import {
  translateCsvCaseForStaging,
  translateCsvCaseToFixturePlan,
} from "./testing-translator";

export const BUILT_IN_SYNTHETIC_ENVIRONMENT: RegisteredTestEnvironment = {
  environmentId: SYNTHETIC_ENVIRONMENT_ID,
  kind: "synthetic_fixture",
  name: "Fixture Sintetis (Proyek)",
  label: "Fixture Sintetis (Proyek)",
  description: "Lingkungan uji fungsional sintetis in-process (*.example.invalid). Belum terhubung ke target aplikasi nyata.",
  baseUrl: "https://fixture.example.invalid",
  originUrl: "https://fixture.example.invalid",
  entryPath: "/",
  entryMarker: "Solusi Digital Terpadu",
  routes: {
    home: "/",
    pricing: "/pricing",
    docs: "/docs",
    download: "/download",
    cart: "/cart",
    contact: "/contact",
  },
  mode: "limited_functional_fixture",
  isBuiltIn: true,
  isRealTarget: false,
  isDefault: true,
  ready: true,
  registryMatched: true,
  checkedEntryPath: "/",
  connectionStatus: "ready",
  connectionMessage: "Fixture sintetis in-process siap dijalankan kapan saja.",
  lastCheckedTitle: "Beranda Fixture Proyek",
  lastCheckedAt: null,
  createdAt: null,
  updatedAt: null,
};

export const REGISTERED_TEST_ENVIRONMENTS: readonly RegisteredTestEnvironment[] = [
  BUILT_IN_SYNTHETIC_ENVIRONMENT,
];

type ParsedGridRow = {
  lineNumber: number;
  cells: string[];
};

function parseCsvWithLocations(csvText: string): { rows: ParsedGridRow[]; errors: CsvValidationError[] } {
  const text = csvText.replace(/^\uFEFF/u, "");
  const rows: ParsedGridRow[] = [];
  const errors: CsvValidationError[] = [];

  let cells: string[] = [];
  let field = "";
  let inQuotes = false;
  let line = 1;
  let rowStartLine = 1;
  let quoteStartLine = 1;
  let quoteStartCol = 1;
  let colIndex = 1;

  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (inQuotes) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          field += '"';
          i++;
        } else {
          inQuotes = false;
        }
      } else {
        if (ch === "\n") line++;
        field += ch;
      }
      continue;
    }

    if (ch === '"') {
      if (field.length === 0) {
        inQuotes = true;
        quoteStartLine = line;
        quoteStartCol = colIndex;
      } else {
        errors.push({
          row: line,
          column: colIndex,
          code: "UNCLOSED_QUOTE",
          message: `Tanda kutip tidak valid di tengah sel pada baris ${line}, kolom ${colIndex}.`,
        });
        return { rows, errors };
      }
    } else if (ch === ",") {
      cells.push(field);
      field = "";
      colIndex++;
    } else if (ch === "\r" || ch === "\n") {
      if (ch === "\r" && text[i + 1] === "\n") i++;
      cells.push(field);
      if (cells.some(c => c.trim().length > 0)) {
        rows.push({ lineNumber: rowStartLine, cells });
      }
      cells = [];
      field = "";
      line++;
      rowStartLine = line;
      colIndex = 1;
    } else {
      field += ch;
    }
  }

  if (inQuotes) {
    errors.push({
      row: quoteStartLine,
      column: quoteStartCol,
      code: "UNCLOSED_QUOTE",
      message: `Tanda kutip tidak ditutup mulai baris ${quoteStartLine}, kolom ${quoteStartCol}.`,
    });
    return { rows, errors };
  }

  if (field.length > 0 || cells.length > 0) {
    cells.push(field);
    if (cells.some(c => c.trim().length > 0)) {
      rows.push({ lineNumber: rowStartLine, cells });
    }
  }

  return { rows, errors };
}

function findColumnIndex(headers: string[], aliases: readonly string[]): number {
  const normalized = headers.map(h => h.trim().toLowerCase().replace(/[\s-]+/g, "_"));
  for (const alias of aliases) {
    const exact = normalized.indexOf(alias);
    if (exact !== -1) return exact;
  }
  for (const alias of aliases) {
    const partial = normalized.findIndex(h => h.includes(alias));
    if (partial !== -1) return partial;
  }
  return -1;
}

function clamp(value: string, max: number): string {
  const trimmed = value.trim();
  return trimmed.length <= max ? trimmed : `${trimmed.slice(0, max - 1)}…`;
}

export function validateAndPreviewCsv(
  csvText: string,
  fileName: string,
  sourceKind: TestingSourceKind,
  options?: {
    environment?: RegisteredTestEnvironment;
    environments?: readonly RegisteredTestEnvironment[];
  },
): TestingCsvPreviewResponse {
  const targetEnv = options?.environment ?? BUILT_IN_SYNTHETIC_ENVIRONMENT;
  const allEnvs = options?.environments ?? REGISTERED_TEST_ENVIRONMENTS;
  const isStaging = targetEnv.kind === "registered_staging";

  const bytes = Buffer.from(csvText, "utf8");
  const fileSha256 = createHash("sha256").update(bytes).digest("hex");
  const errors: CsvValidationError[] = [];

  if (!/^[A-Za-z0-9][A-Za-z0-9_. -]{0,119}$/.test(fileName) || !fileName.toLowerCase().endsWith(".csv")) {
    errors.push({
      row: 1,
      column: 1,
      code: "INVALID_FILE_NAME",
      message: "Nama file harus berekstensi .csv dan memakai karakter aman (tanpa path traversal).",
    });
  }

  if (csvText.trim().length === 0 || /[\u0000-\u0008\u000b\u000c\u000e-\u001f]/u.test(csvText)) {
    errors.push({
      row: 1,
      column: 1,
      code: "EMPTY_CSV",
      message: "File CSV kosong atau mengandung karakter kontrol biner yang tidak valid.",
    });
  }

  const parsed = errors.length === 0 ? parseCsvWithLocations(csvText) : { rows: [], errors: [] };
  errors.push(...parsed.errors);

  const headers = parsed.rows[0]?.cells.map(c => c.trim()) ?? [];
  if (errors.length === 0 && headers.length === 0) {
    errors.push({
      row: 1,
      column: 1,
      code: "EMPTY_CSV",
      message: "Header CSV tidak ditemukan pada baris 1.",
    });
  }

  if (errors.length === 0 && parsed.rows.length < 2) {
    errors.push({
      row: 2,
      column: 1,
      code: "MISSING_DATA_ROWS",
      message: "File CSV harus memiliki minimal 1 baris test case setelah baris header.",
    });
  }

  const idIdx = findColumnIndex(headers, ["test_case_id", "tc_id", "case_id", "id", "kode"]);
  const effectiveIdIdx = idIdx >= 0 ? idIdx : 0;
  const titleIdx = findColumnIndex(headers, ["title", "test_case_title", "test_case", "scenario", "case_name", "name", "summary", "judul"]);
  const stepsIdx = findColumnIndex(headers, ["steps", "test_steps", "step", "action", "actions", "langkah", "langkah_uji", "description", "deskripsi"]);
  const expectedIdx = findColumnIndex(headers, ["expected_result", "expected", "hasil_diharapkan", "expected_outcome"]);
  const moduleIdx = findColumnIndex(headers, ["module", "feature", "section", "area", "modul"]);
  const priorityIdx = findColumnIndex(headers, ["priority", "severity", "prioritas"]);

  const seenIds = new Map<string, number>();
  const cases: TestingPreviewCase[] = [];

  if (errors.length === 0) {
    for (let i = 1; i < parsed.rows.length; i++) {
      const row = parsed.rows[i];
      if (row.cells.length !== headers.length) {
        errors.push({
          row: row.lineNumber,
          column: Math.min(row.cells.length, headers.length) + 1,
          code: "COLUMN_COUNT_MISMATCH",
          message: `Baris ${row.lineNumber} memiliki ${row.cells.length} kolom, tetapi header memiliki ${headers.length} kolom.`,
        });
        if (errors.length >= 20) break;
        continue;
      }

      const rawId = (row.cells[effectiveIdIdx] ?? "").trim();
      if (!rawId) {
        errors.push({
          row: row.lineNumber,
          column: effectiveIdIdx + 1,
          code: "MISSING_CASE_ID",
          message: `ID test case kosong pada baris ${row.lineNumber}, kolom ${effectiveIdIdx + 1}.`,
        });
        if (errors.length >= 20) break;
        continue;
      }

      const caseKey = clamp(rawId, 120);
      const normKey = caseKey.toUpperCase();
      const firstLine = seenIds.get(normKey);
      if (firstLine !== undefined) {
        errors.push({
          row: row.lineNumber,
          column: effectiveIdIdx + 1,
          code: "DUPLICATE_CASE_ID",
          message: `ID test case "${caseKey}" pada baris ${row.lineNumber}, kolom ${effectiveIdIdx + 1} duplikat dengan baris ${firstLine}.`,
        });
        if (errors.length >= 20) break;
        continue;
      }
      seenIds.set(normKey, row.lineNumber);

      if (cases.length >= TESTING_MAX_CASES_PER_RUN) {
        errors.push({
          row: row.lineNumber,
          column: 1,
          code: "TOO_MANY_CASES",
          message: `Jumlah test case melebihi batas ${TESTING_MAX_CASES_PER_RUN} case per sesi (baris ${row.lineNumber}).`,
        });
        break;
      }

      const rawTitle = (titleIdx >= 0 ? row.cells[titleIdx] : row.cells[1] ?? row.cells[0])?.trim() || caseKey;
      const rawSteps = (stepsIdx >= 0 ? row.cells[stepsIdx] : "")?.trim() || "";
      const rawExpected = (expectedIdx >= 0 ? row.cells[expectedIdx] : "")?.trim() || "";
      const rawModule = (moduleIdx >= 0 ? row.cells[moduleIdx] : "")?.trim() || "";
      const rawPriority = (priorityIdx >= 0 ? row.cells[priorityIdx] : "")?.trim() || "";

      const rowInput = {
        caseKey,
        module: rawModule,
        title: rawTitle,
        steps: rawSteps,
        expected: rawExpected,
      };
      const translation = isStaging
        ? translateCsvCaseForStaging(rowInput, targetEnv.originUrl)
        : translateCsvCaseToFixturePlan(rowInput);

      cases.push({
        rowIndex: i,
        caseKey,
        title: clamp(rawTitle, 300),
        steps: clamp(rawSteps, 1000),
        expected: clamp(rawExpected, 1000),
        module: clamp(rawModule, 120),
        priority: clamp(rawPriority, 60),
        suggestedScenarioId: translation.scenarioId,
        runnableByDefault: translation.scenarioId !== null,
        translationStatus: translation.translationStatus,
        actionSummary: translation.actionSummary,
        blockReason: translation.blockReason,
        actionPlan: translation.actionPlan,
        stagingPlan: translation.stagingPlan ?? null,
      });
    }
  }

  const mappedCount = cases.filter(c => c.suggestedScenarioId !== null).length;
  const translatedCount = cases.filter(c => c.translationStatus === "translated").length;
  const blockedCount = cases.length - mappedCount;

  return {
    valid: errors.length === 0 && cases.length > 0,
    hasRunnableCases: mappedCount > 0,
    environmentId: targetEnv.environmentId,
    environmentKind: targetEnv.kind,
    environmentName: targetEnv.name,
    registryMatched: targetEnv.registryMatched,
    connectionStatus: targetEnv.connectionStatus,
    sourceKind,
    fileName,
    sizeBytes: bytes.length,
    fileSha256,
    headers,
    totalCases: cases.length,
    mappedCount,
    translatedCount,
    blockedCount,
    errors,
    cases,
    scenarios: isStaging ? listApprovedStagingScenarios() : listApprovedScenarios(),
    environments: [...allEnvs],
  };
}

// Neutralize CSV formula injection (OWASP CSV Injection defense) for spreadsheet clients.
export function sanitizeCsvCellForExport(value: string): string {
  const raw = String(value ?? "");
  const trimmedLeading = raw.replace(/^[\u0000-\u0020]+/u, "");
  const dangerous = /^[=+\-@\t\r\n]/u.test(raw) || /^[=+\-@]/u.test(trimmedLeading);
  const safe = dangerous ? `'${raw}` : raw;
  if (/[",\r\n]/u.test(safe)) {
    return `"${safe.replace(/"/g, '""')}"`;
  }
  return safe;
}

export type ExportableCaseResult = {
  caseKey: string;
  status: string;
  scenarioId: string | null;
  actual: string;
  blockReason: string;
  evidenceSummary: string;
  bugDraftId: string | null;
  durationMs: number | null;
  finishedAt: string | null;
};

export function buildResultExportCsv(sourceCsv: string, results: ExportableCaseResult[]): string {
  const parsed = parseCsvWithLocations(sourceCsv);
  const resultColumns = [
    "Execution Status",
    "Scenario ID",
    "Actual Result",
    "Block Reason",
    "Evidence Summary",
    "Bug Draft ID",
    "Duration (ms)",
    "Executed At",
  ];
  const byKey = new Map(results.map(r => [r.caseKey.toUpperCase(), r]));

  if (parsed.rows.length === 0) {
    const header = ["Case ID", ...resultColumns].map(sanitizeCsvCellForExport).join(",");
    const lines = results.map(r => [
      r.caseKey,
      r.status,
      r.scenarioId ?? "",
      r.actual,
      r.blockReason,
      r.evidenceSummary,
      r.bugDraftId ?? "",
      r.durationMs !== null ? String(r.durationMs) : "",
      r.finishedAt ?? "",
    ].map(sanitizeCsvCellForExport).join(","));
    return [header, ...lines].join("\r\n") + "\r\n";
  }

  const headers = parsed.rows[0].cells;
  const idIdx = findColumnIndex(headers, ["test_case_id", "tc_id", "case_id", "id", "kode"]);
  const effectiveIdIdx = idIdx >= 0 ? idIdx : 0;

  const outLines: string[] = [
    [...headers, ...resultColumns].map(sanitizeCsvCellForExport).join(","),
  ];

  for (let i = 1; i < parsed.rows.length; i++) {
    const cells = parsed.rows[i].cells;
    const rawKey = (cells[effectiveIdIdx] ?? "").trim();
    const match = byKey.get(clamp(rawKey, 120).toUpperCase());
    const appended = match
      ? [
        match.status,
        match.scenarioId ?? "",
        match.actual,
        match.blockReason,
        match.evidenceSummary,
        match.bugDraftId ?? "",
        match.durationMs !== null ? String(match.durationMs) : "",
        match.finishedAt ?? "",
      ]
      : ["not_selected", "", "", "", "", "", "", ""];
    outLines.push([...cells, ...appended].map(sanitizeCsvCellForExport).join(","));
  }

  return outLines.join("\r\n") + "\r\n";
}

export function normalizeAutomationQaResults(payload: AutomationQaStructuredResult) {
  return payload.results.map(item => {
    const isStructured = item.scenarioId === STRUCTURED_SCENARIO_ID;
    const approved = item.scenarioId
      ? (isStructured
          ? { scenarioId: STRUCTURED_SCENARIO_ID }
          : (getApprovedScenario(item.scenarioId) ?? getApprovedStagingScenario(item.scenarioId)))
      : null;
    if (item.runnerError && item.runnerError.trim().length > 0) {
      return {
        caseKey: item.caseKey,
        scenarioId: approved?.scenarioId ?? null,
        status: "blocked" as const,
        expected: item.expected,
        actual: "Eksekusi tidak dapat diselesaikan karena gangguan runner/lingkungan.",
        evidenceSummary: "",
        blockReason: clamp(`Gangguan runner: ${item.runnerError.trim()}`, 500),
        durationMs: item.durationMs,
        startedAt: item.startedAt,
        finishedAt: item.finishedAt,
        eligibleForBugDraft: false,
      };
    }
    if (item.status !== "skipped" && !approved) {
      return {
        caseKey: item.caseKey,
        scenarioId: null,
        status: "blocked" as const,
        expected: item.expected,
        actual: "Tidak dijalankan karena skenario tidak terdaftar dalam katalog yang disetujui.",
        evidenceSummary: "",
        blockReason: "Skenario tidak terdaftar pada katalog skenario fungsional pradefinisi.",
        durationMs: item.durationMs,
        startedAt: item.startedAt,
        finishedAt: item.finishedAt,
        eligibleForBugDraft: false,
      };
    }
    const hasEvidence = item.evidenceSummary.trim().length > 0;
    return {
      caseKey: item.caseKey,
      scenarioId: approved?.scenarioId ?? null,
      status: item.status,
      expected: item.expected,
      actual: item.actual,
      evidenceSummary: item.evidenceSummary.trim(),
      blockReason: item.status === "blocked" ? item.blockReason.trim() : "",
      durationMs: item.durationMs,
      startedAt: item.startedAt,
      finishedAt: item.finishedAt,
      eligibleForBugDraft: item.status === "failed" && hasEvidence,
    };
  });
}
