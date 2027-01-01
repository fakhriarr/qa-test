import "./only";
import { createHash, randomBytes } from "node:crypto";
import type { SupabaseClient } from "@supabase/supabase-js";
import {
  STRUCTURED_SCENARIO_ID,
  SYNTHETIC_ENVIRONMENT_ID,
  TESTING_CSV_MAX_BYTES,
  automationQaStructuredResultSchema,
  createTestingEnvironmentSchema,
  createTestingRunFromJobVersionSchema,
  previewJobVersionSchema,
  selectTestingEnvironmentSchema,
  stagingReadonlyPlanSchema,
  structuredFixturePlanSchema,
  testingEnvironmentIdSchema,
  updateTestingEnvironmentSchema,
  uploadedSelectedCasesSchema,
  type BugReportDraft,
  type CheckTestingEnvironmentResponse,
  type DeleteTestingEnvironmentResponse,
  type EnvironmentConnectionStatus,
  type ExistingTestCaseVersionOption,
  type RegisteredTestEnvironment,
  type StagingReadonlyPlan,
  type StructuredFixturePlan,
  type TestingCatalogResponse,
  type TestingCsvPreviewResponse,
  type TestingEnvironmentId,
  type TestingRun,
  type TestingRunCase,
  type TestingSourceKind,
  type UpdateTestingEnvironmentResponse,
} from "../contracts/testing";
import { uuidSchema } from "../contracts";
import type { TestRunCaseStatus, TestRunEnvironment, TestRunMode, TestRunStatus } from "../contracts/test-runs";
import { body, boundedBytes, parse } from "./boundary";
import type { AppConfig } from "./config";
import { databaseFault } from "./database-errors";
import { assert, Fault } from "./errors";
import { timeStage } from "./server-timing";
import { TESTING_XLSX_MAX_BYTES, workbookReferenceCsv } from "./testing-xlsx";
import { sourceWorkbookPath, storePrivateTestingWorkbook } from "./testing-xlsx-storage";
import type { VersionBytesLoader } from "./test-runs";

const defaultVersionBytesLoader: VersionBytesLoader = async (...args) => {
  const { readVerifiedArtifactVersionBytes } = await import("./artifacts");
  return readVerifiedArtifactVersionBytes(...args);
};
import { getApprovedScenario, listApprovedScenarios } from "./test-scenarios";
import {
  BUILT_IN_SYNTHETIC_ENVIRONMENT,
  buildResultExportCsv,
  normalizeAutomationQaResults,
  validateAndPreviewCsv,
} from "./testing-csv";
import {
  defaultStagingPageFetcher,
  executeRegisteredStagingCases,
  getApprovedStagingScenario,
  listApprovedStagingScenarios,
  performStagingConnectionCheck,
  readStagingRegistryConfig,
  resolveEnvironmentStagingTarget,
  type StagingPageFetcher,
  type StagingRegistryConfig,
  type StagingTargetResolution,
} from "./testing-staging";

const MULTIPART_TESTING_MAX_BYTES = TESTING_XLSX_MAX_BYTES + 65_536;

export type StagingRuntimeOptions = {
  registry?: StagingRegistryConfig;
  fetcher?: StagingPageFetcher;
  runnerSecret?: string;
};

type TestEnvironmentRow = {
  environment_id: string;
  name: string;
  base_url: string;
  origin_url: string;
  entry_path: string;
  entry_marker: string;
  routes_json: unknown;
  is_default: boolean;
  last_check_status: EnvironmentConnectionStatus;
  last_check_message: string;
  last_checked_title: string;
  last_checked_at: string | null;
  created_at: string;
  updated_at: string;
};

type TestingRunRow = {
  run_id: string;
  source_kind: TestingSourceKind;
  csv_source_id: string | null;
  test_environment_id?: string | null;
  environment_name?: string;
  environment_base_url?: string;
  job_id: string | null;
  execution_id: string | null;
  deliverable_id: string | null;
  version_id: string | null;
  version_number: number;
  file_name: string;
  file_sha256: string;
  mode: TestRunMode;
  environment: TestRunEnvironment;
  status: TestRunStatus | "queued";
  execution_attempt_id?: string | null;
  delivery_status?: TestingRun["deliveryStatus"];
  summary_text?: string;
  last_error?: string | null;
  version?: number;
  note: string;
  total_cases: number;
  passed_cases: number;
  failed_cases: number;
  blocked_cases: number;
  skipped_cases: number;
  started_at: string | null;
  finished_at: string | null;
  created_at: string;
  updated_at: string;
};

type TestingRunCaseRow = {
  run_case_id: string;
  case_index: number;
  case_key: string;
  case_title: string;
  reference_expected: string;
  scenario_id: string | null;
  scenario_title: string;
  skip_requested: boolean;
  status: TestRunCaseStatus;
  expected_text: string;
  actual_text: string;
  evidence_summary?: string;
  evidence_url?: string;
  error_message?: string;
  block_reason: string;
  bug_draft_id?: string | null;
  action_plan?: unknown;
  translation_reason?: string;
  duration_ms: number | null;
  started_at: string | null;
  finished_at: string | null;
};

type BugReportDraftRow = {
  bug_draft_id: string;
  fingerprint: string;
  status: "draft";
  environment: TestRunEnvironment;
  test_environment_id?: string | null;
  case_key: string;
  scenario_id: string;
  title: string;
  expected_text: string;
  actual_text: string;
  evidence_summary: string;
  first_run_id: string;
  latest_run_id: string;
  occurrence_count: number;
  created_at: string;
  updated_at: string;
};

const environmentColumns = [
  "environment_id", "name", "base_url", "origin_url", "entry_path", "entry_marker", "routes_json",
  "is_default", "last_check_status", "last_check_message", "last_checked_title", "last_checked_at",
  "created_at", "updated_at",
].join(",");

const runColumns = [
  "run_id", "source_kind", "csv_source_id", "test_environment_id",
  "environment_name", "environment_base_url", "job_id", "execution_id",
  "deliverable_id", "version_id", "version_number", "file_name", "file_sha256",
  "mode", "environment", "status", "note", "total_cases", "passed_cases",
  "execution_attempt_id", "delivery_status", "summary_text", "last_error", "version",
  "failed_cases", "blocked_cases", "skipped_cases", "started_at", "finished_at",
  "created_at", "updated_at",
].join(",");

const caseColumns = [
  "run_case_id", "case_index", "case_key", "case_title", "reference_expected",
  "scenario_id", "scenario_title", "skip_requested", "status", "expected_text",
  "actual_text", "evidence_summary", "evidence_url", "error_message", "block_reason", "action_plan", "translation_reason",
  "duration_ms", "started_at", "finished_at",
].join(",");

const bugDraftColumns = [
  "bug_draft_id", "fingerprint", "status", "environment", "test_environment_id", "case_key",
  "scenario_id", "title", "expected_text", "actual_text", "evidence_summary",
  "first_run_id", "latest_run_id", "occurrence_count", "created_at", "updated_at",
].join(",");

function environmentTargetResolution(
  row: TestEnvironmentRow,
  registry: StagingRegistryConfig,
): StagingTargetResolution {
  return resolveEnvironmentStagingTarget({
    originUrl: row.origin_url,
    entryPath: row.entry_path,
    entryMarker: row.entry_marker,
    routes: row.routes_json,
  }, registry);
}

function environmentDto(
  row: TestEnvironmentRow,
  registry: StagingRegistryConfig,
): RegisteredTestEnvironment {
  const resolution = environmentTargetResolution(row, registry);
  const registryMatched = resolution.target !== null;
  const staleUnregistered = row.last_check_status === "unregistered_target";
  const effectiveStatus: EnvironmentConnectionStatus = resolution.allowlistBlocked
    ? "unregistered_target"
    : registryMatched
      ? (staleUnregistered ? "unchecked" : row.last_check_status)
      : "connection_blocked";
  const effectiveMessage = row.last_check_message || (
    registryMatched
      ? "Environment siap diperiksa. Klik Cek koneksi untuk memverifikasi halaman awal."
      : (resolution.message ?? "Environment belum memiliki URL/path target yang valid.")
  );

  return {
    environmentId: row.environment_id,
    kind: "registered_staging",
    name: row.name,
    label: row.name,
    description: `${row.base_url} · Runner staging baca-saja + klik navigasi non-submit terisolasi.`,
    baseUrl: row.base_url,
    originUrl: row.origin_url,
    entryPath: resolution.target?.entryPath ?? row.entry_path ?? "/",
    entryMarker: resolution.target?.entryMarker ?? row.entry_marker ?? "",
    routes: resolution.target?.routes ?? {},
    mode: "registered_staging_readonly",
    isBuiltIn: false,
    isRealTarget: true,
    isDefault: Boolean(row.is_default),
    ready: registryMatched && effectiveStatus === "ready",
    registryMatched: registryMatched && !resolution.allowlistBlocked,
    checkedEntryPath: resolution.target?.entryPath ?? null,
    connectionStatus: effectiveStatus,
    connectionMessage: effectiveMessage,
    lastCheckedTitle: row.last_checked_title ?? "",
    lastCheckedAt: row.last_checked_at ?? null,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function bugDraftDto(row: BugReportDraftRow, linkedRunIds?: string[]): BugReportDraft {
  const dto: BugReportDraft = {
    bugDraftId: row.bug_draft_id,
    fingerprint: row.fingerprint,
    status: row.status,
    environment: row.environment,
    testEnvironmentId: row.test_environment_id ?? null,
    caseKey: row.case_key,
    scenarioId: row.scenario_id,
    title: row.title,
    expected: row.expected_text,
    actual: row.actual_text,
    evidenceSummary: row.evidence_summary,
    firstRunId: row.first_run_id,
    latestRunId: row.latest_run_id,
    occurrenceCount: row.occurrence_count,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
  if (linkedRunIds) dto.linkedRunIds = linkedRunIds;
  return dto;
}

function splitStoredPlan(raw: unknown): {
  actionPlan: StructuredFixturePlan | null;
  stagingPlan: StagingReadonlyPlan | null;
} {
  if (!raw || typeof raw !== "object") {
    return { actionPlan: null, stagingPlan: null };
  }
  const stg = stagingReadonlyPlanSchema.safeParse(raw);
  if (stg.success) {
    return { actionPlan: null, stagingPlan: stg.data };
  }
  const fix = structuredFixturePlanSchema.safeParse(raw);
  if (fix.success) {
    return { actionPlan: fix.data, stagingPlan: null };
  }
  return { actionPlan: null, stagingPlan: null };
}

function runCaseDto(row: TestingRunCaseRow, bugDraftByCaseId?: Map<string, string>): TestingRunCase {
  const { actionPlan, stagingPlan } = splitStoredPlan(row.action_plan);
  return {
    runCaseId: row.run_case_id,
    caseIndex: row.case_index,
    caseKey: row.case_key,
    caseTitle: row.case_title,
    referenceExpected: row.reference_expected,
    scenarioId: row.scenario_id,
    scenarioTitle: row.scenario_title,
    skipRequested: row.skip_requested,
    status: row.status,
    expected: row.expected_text,
    actual: row.actual_text,
    evidenceSummary: row.evidence_summary ?? "",
    evidenceUrl: row.evidence_url ?? "",
    errorMessage: row.error_message ?? "",
    blockReason: row.block_reason,
    bugDraftId: row.bug_draft_id ?? bugDraftByCaseId?.get(row.run_case_id) ?? null,
    actionPlan,
    stagingPlan,
    translationReason: row.translation_reason ?? "",
    durationMs: row.duration_ms,
    startedAt: row.started_at,
    finishedAt: row.finished_at,
  };
}

function testingRunDto(
  row: TestingRunRow,
  cases?: TestingRunCaseRow[],
  bugDrafts?: BugReportDraftRow[],
  bugDraftByCaseId?: Map<string, string>,
): TestingRun {
  const dto: TestingRun = {
    runId: row.run_id,
    sourceKind: row.source_kind ?? "job_version",
    csvSourceId: row.csv_source_id ?? null,
    testEnvironmentId: row.test_environment_id ?? null,
    environmentName: row.environment_name ?? BUILT_IN_SYNTHETIC_ENVIRONMENT.name,
    environmentBaseUrl: row.environment_base_url ?? BUILT_IN_SYNTHETIC_ENVIRONMENT.baseUrl,
    jobId: row.job_id ?? null,
    executionId: row.execution_id ?? null,
    deliverableId: row.deliverable_id ?? null,
    versionId: row.version_id ?? null,
    versionNumber: row.version_number,
    fileName: row.file_name,
    fileSha256: row.file_sha256,
    mode: row.mode,
    environment: row.environment,
    status: row.status === "queued" ? "created" : row.status,
    ...(row.execution_attempt_id ? { executionId: row.execution_attempt_id, automationStatus: row.status,
      deliveryStatus: row.delivery_status, summary: row.summary_text, lastError: row.last_error, version: row.version } : {}),
    note: row.note,
    counts: {
      total: row.total_cases,
      passed: row.passed_cases,
      failed: row.failed_cases,
      blocked: row.blocked_cases,
      skipped: row.skipped_cases,
    },
    exportCsvUrl: `/api/v1/testing/runs/${row.run_id}/export.csv`,
    sourceCsvUrl: `/api/v1/testing/runs/${row.run_id}/source.csv`,
    startedAt: row.started_at,
    finishedAt: row.finished_at,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
  if (cases) dto.cases = cases.map(c => runCaseDto(c, bugDraftByCaseId));
  if (bugDrafts) dto.bugDrafts = bugDrafts.map(d => bugDraftDto(d));
  return dto;
}

function sha256Hex(value: string | Buffer): string {
  return createHash("sha256").update(value).digest("hex");
}

function decodeUtf8Strict(bytes: Buffer): string {
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    throw new Fault(400, "INVALID_ARTIFACT", "File CSV harus menggunakan encoding UTF-8 yang valid.");
  }
}

export async function listTestingEnvironments(
  client: SupabaseClient,
  runtime?: StagingRuntimeOptions,
): Promise<{ selectedEnvironmentId: TestingEnvironmentId; environments: RegisteredTestEnvironment[] }> {
  const registry = runtime?.registry ?? readStagingRegistryConfig();
  const { data, error } = await client
    .from("qa_test_environments")
    .select(environmentColumns)
    .order("created_at", { ascending: false })
    .order("environment_id", { ascending: false })
    .limit(20);
  if (error) throw databaseFault(error);

  const customRows = (data ?? []) as unknown as TestEnvironmentRow[];
  const customEnvs = customRows.map(row => environmentDto(row, registry));
  const defaultCustom = customEnvs.find(env => env.isDefault) ?? null;

  const syntheticEnv: RegisteredTestEnvironment = {
    ...BUILT_IN_SYNTHETIC_ENVIRONMENT,
    isDefault: defaultCustom === null,
  };

  return {
    selectedEnvironmentId: defaultCustom ? defaultCustom.environmentId : SYNTHETIC_ENVIRONMENT_ID,
    environments: [syntheticEnv, ...customEnvs],
  };
}

export async function createTestingEnvironment(
  request: Request,
  client: SupabaseClient,
  idempotencyKey: string,
  runtime?: StagingRuntimeOptions,
): Promise<{
  status: 200 | 201;
  payload: {
    environment: RegisteredTestEnvironment;
    selectedEnvironmentId: TestingEnvironmentId;
    environments: RegisteredTestEnvironment[];
    replay: boolean;
  };
}> {
  const registry = runtime?.registry ?? readStagingRegistryConfig();
  const input = await body(request, createTestingEnvironmentSchema);
  const originUrl = new URL(input.baseUrl).origin.toLowerCase();
  const fingerprint = sha256Hex(JSON.stringify({
    name: input.name,
    baseUrl: input.baseUrl,
    entryPath: input.entryPath,
    entryMarker: input.entryMarker,
    routes: input.routes ?? {},
    setDefault: input.setDefault,
  }));

  const created = await client.rpc("qa_create_test_environment", {
    p_name: input.name,
    p_base_url: input.baseUrl,
    p_origin_url: originUrl,
    p_set_default: input.setDefault,
    p_idempotency_key: idempotencyKey,
    p_fingerprint: fingerprint,
    p_entry_path: input.entryPath,
    p_entry_marker: input.entryMarker,
    p_routes_json: input.routes ?? {},
  });
  if (created.error) throw databaseFault(created.error);

  const createdData = created.data as { environment: TestEnvironmentRow; replay: boolean };
  const listed = await listTestingEnvironments(client, { registry, fetcher: runtime?.fetcher });
  const env = listed.environments.find(e => e.environmentId === createdData.environment.environment_id)
    ?? environmentDto(createdData.environment, registry);

  return {
    status: createdData.replay ? 200 : 201,
    payload: {
      environment: env,
      selectedEnvironmentId: listed.selectedEnvironmentId,
      environments: listed.environments,
      replay: Boolean(createdData.replay),
    },
  };
}

export async function updateTestingEnvironment(
  request: Request,
  client: SupabaseClient,
  environmentId: string,
  runtime?: StagingRuntimeOptions,
): Promise<UpdateTestingEnvironmentResponse> {
  const registry = runtime?.registry ?? readStagingRegistryConfig();
  const parsedId = parse(uuidSchema, environmentId);
  const input = await body(request, updateTestingEnvironmentSchema);
  const originUrl = input.baseUrl === undefined ? null : new URL(input.baseUrl).origin.toLowerCase();

  const updated = await client.rpc("qa_update_test_environment", {
    p_environment_id: parsedId,
    p_name: input.name ?? null,
    p_base_url: input.baseUrl ?? null,
    p_origin_url: originUrl,
    p_entry_path: input.entryPath ?? null,
    p_entry_marker: input.entryMarker ?? null,
    p_routes_json: input.routes ?? null,
  });
  if (updated.error) throw databaseFault(updated.error);

  const listed = await listTestingEnvironments(client, { registry, fetcher: runtime?.fetcher });
  const row = updated.data as TestEnvironmentRow;
  const env = listed.environments.find(e => e.environmentId === row.environment_id)
    ?? environmentDto(row, registry);
  return {
    environment: env,
    selectedEnvironmentId: listed.selectedEnvironmentId,
    environments: listed.environments,
  };
}

export async function deleteTestingEnvironment(
  client: SupabaseClient,
  environmentId: string,
  runtime?: StagingRuntimeOptions,
): Promise<DeleteTestingEnvironmentResponse> {
  const parsedId = parse(uuidSchema, environmentId);
  const deleted = await client.rpc("qa_delete_test_environment", {
    p_environment_id: parsedId,
  });
  if (deleted.error) throw databaseFault(deleted.error);
  const listed = await listTestingEnvironments(client, runtime);
  return {
    deletedEnvironmentId: parsedId,
    selectedEnvironmentId: listed.selectedEnvironmentId,
    environments: listed.environments,
  };
}

export async function selectTestingEnvironment(
  request: Request,
  client: SupabaseClient,
  runtime?: StagingRuntimeOptions,
): Promise<{ selectedEnvironmentId: TestingEnvironmentId; environments: RegisteredTestEnvironment[] }> {
  const input = await body(request, selectTestingEnvironmentSchema);
  const selected = await client.rpc("qa_select_test_environment", {
    p_environment_id: input.environmentId,
  });
  if (selected.error) throw databaseFault(selected.error);
  return listTestingEnvironments(client, runtime);
}

export async function checkTestingEnvironmentConnection(
  client: SupabaseClient,
  environmentId: TestingEnvironmentId,
  runtime?: StagingRuntimeOptions,
): Promise<CheckTestingEnvironmentResponse> {
  const parsedId = parse(testingEnvironmentIdSchema, environmentId);
  const registry = runtime?.registry ?? readStagingRegistryConfig();
  const fetcher = runtime?.fetcher ?? defaultStagingPageFetcher;

  if (parsedId === SYNTHETIC_ENVIRONMENT_ID) {
    const checkedAt = new Date().toISOString();
    const listed = await listTestingEnvironments(client, { registry, fetcher });
    const synth = listed.environments[0] ?? BUILT_IN_SYNTHETIC_ENVIRONMENT;
    return {
      environment: synth,
      check: {
        environmentId: SYNTHETIC_ENVIRONMENT_ID,
        reachable: true,
        registryMatched: true,
        status: "ready",
        checkedPath: "/",
        httpStatus: 200,
        pageTitle: "Beranda Fixture Proyek",
        markerExpected: "Solusi Digital Terpadu",
        markerMatched: true,
        latencyMs: 0,
        checkedAt,
        message: "Fixture sintetis in-process siap dijalankan kapan saja.",
      },
    };
  }

  const { data: envRow, error: envError } = await client
    .from("qa_test_environments")
    .select(environmentColumns)
    .eq("environment_id", parsedId)
    .maybeSingle<TestEnvironmentRow>();
  if (envError) throw databaseFault(envError);
  assert(envRow, 404, "ENVIRONMENT_NOT_FOUND", "Environment pengujian tidak ditemukan.");

  const reserved = await client.rpc("qa_reserve_environment_check", {
    p_environment_id: envRow.environment_id,
  });
  if (reserved.error) {
    if (reserved.error.message === "RATE_LIMITED") {
      throw new Fault(429, "RATE_LIMITED", "Terlalu banyak cek koneksi (maksimal 10 per menit). Tunggu sebentar lalu coba lagi.");
    }
    throw databaseFault(reserved.error);
  }

  const resolution = environmentTargetResolution(envRow, registry);
  const checkResult = await performStagingConnectionCheck({
    environmentId: envRow.environment_id,
    target: resolution.target,
    allowlistBlocked: resolution.allowlistBlocked,
    invalidMessage: resolution.message,
    fetcher,
  });

  const recorded = await client.rpc("qa_record_environment_check", {
    p_environment_id: envRow.environment_id,
    p_status: checkResult.status,
    p_message: checkResult.message,
    p_title: checkResult.pageTitle ?? "",
  });
  if (recorded.error) throw databaseFault(recorded.error);

  const updatedDto = environmentDto(recorded.data as TestEnvironmentRow, registry);
  return {
    environment: updatedDto,
    check: {
      environmentId: envRow.environment_id,
      ...checkResult,
    },
  };
}

export async function getTestingCatalog(
  client: SupabaseClient,
  runtime?: StagingRuntimeOptions,
): Promise<TestingCatalogResponse> {
  const [
    envList,
    { data: artifacts, error: artError },
    { data: versions, error: verError },
    { data: jobs, error: jobError },
  ] = await Promise.all([
    listTestingEnvironments(client, runtime),
    client.from("qa_artifacts").select("deliverable_id,job_id,kind,active_version_id").eq("kind", "test_case").not("ready_at", "is", null),
    client.from("qa_artifact_versions")
      .select("version_id,deliverable_id,job_id,version_number,file_name,size_bytes,sha256,document_status,ready_at")
      .not("ready_at", "is", null)
      .order("ready_at", { ascending: false })
      .limit(100),
    client.from("qa_jobs").select("job_id,input").order("created_at", { ascending: false }).limit(100),
  ]);
  if (artError) throw databaseFault(artError);
  if (verError) throw databaseFault(verError);
  if (jobError) throw databaseFault(jobError);

  const testCaseArtById = new Map(
    ((artifacts ?? []) as Array<{ deliverable_id: string; job_id: string; active_version_id: string | null }>)
      .map(a => [a.deliverable_id, a]),
  );
  const targetByJobId = new Map(
    ((jobs ?? []) as Array<{ job_id: string; input?: { targetUrl?: string } | null }>)
      .map(j => [j.job_id, typeof j.input?.targetUrl === "string" ? j.input.targetUrl : ""]),
  );

  const existingSources: ExistingTestCaseVersionOption[] = [];
  for (const v of (versions ?? []) as Array<{
    version_id: string; deliverable_id: string; job_id: string; version_number: number;
    file_name: string; size_bytes: number; sha256: string; document_status: "draft" | "final"; ready_at: string;
  }>) {
    const art = testCaseArtById.get(v.deliverable_id);
    if (!art) continue;
    existingSources.push({
      jobId: v.job_id,
      targetUrl: targetByJobId.get(v.job_id) ?? "",
      deliverableId: v.deliverable_id,
      versionId: v.version_id,
      versionNumber: v.version_number,
      fileName: v.file_name,
      sizeBytes: v.size_bytes,
      sha256: v.sha256,
      documentStatus: v.document_status,
      isActive: art.active_version_id ? art.active_version_id === v.version_id : v.version_number === 1,
      readyAt: v.ready_at,
    });
  }

  return {
    selectedEnvironmentId: envList.selectedEnvironmentId,
    environments: envList.environments,
    scenarios: listApprovedScenarios(),
    stagingScenarios: listApprovedStagingScenarios(),
    existingSources,
  };
}

async function resolveTargetEnvironment(
  client: SupabaseClient,
  rawEnvironmentId: string,
  runtime?: StagingRuntimeOptions,
): Promise<{ targetEnv: RegisteredTestEnvironment; environments: RegisteredTestEnvironment[] }> {
  const envId = parse(testingEnvironmentIdSchema, rawEnvironmentId);
  const listed = await listTestingEnvironments(client, runtime);
  const targetEnv = listed.environments.find(e => e.environmentId === envId);
  assert(targetEnv, 404, "ENVIRONMENT_NOT_FOUND", "Environment pengujian tidak ditemukan.");
  return { targetEnv, environments: listed.environments };
}

// XLSX versions are projected to an internal CSV (never executed, never stored); CSV versions pass through unchanged.
export async function versionCsv(artifact: { fileName: string; bytes: Buffer }, maxArchiveBytes = TESTING_XLSX_MAX_BYTES): Promise<{ fileName: string; csvText: string }> {
  if (!artifact.fileName.toLowerCase().endsWith(".xlsx")) return { fileName: artifact.fileName, csvText: decodeUtf8Strict(artifact.bytes) };
  try {
    return { fileName: artifact.fileName.replace(/\.xlsx$/i, ".csv"), csvText: (await workbookReferenceCsv(artifact.bytes, maxArchiveBytes)).csvText };
  } catch {
    throw new Fault(422, "INVALID_WORKBOOK", "Workbook tidak valid atau tidak didukung.");
  }
}

async function previewUploadedTestingFile(
  file: File,
  bytes: Buffer,
  targetEnv: RegisteredTestEnvironment,
  environments: readonly RegisteredTestEnvironment[],
) {
  const isXlsx = file.name.toLowerCase().endsWith(".xlsx");
  const source = await versionCsv({ fileName: file.name, bytes });
  const preview = await timeStage("parse", () => validateAndPreviewCsv(source.csvText, source.fileName, isXlsx ? "uploaded_xlsx" : "uploaded_csv", {
    environment: targetEnv,
    environments,
  }));
  return {
    csvText: source.csvText,
    preview: isXlsx ? { ...preview, fileName: file.name, fileSha256: sha256Hex(bytes), sizeBytes: bytes.length } : preview,
  };
}

function validateUploadedTestingFile(file: File, form: FormData) {
  const isXlsx = file.name.toLowerCase().endsWith(".xlsx");
  if (isXlsx) {
    assert(/^[A-Za-z0-9][A-Za-z0-9_. -]{0,119}$/.test(file.name), 400, "INVALID_FILE", "Nama file XLSX tidak valid.");
    const fields = [...form.keys()];
    assert(new Set(fields).size === fields.length && fields.every(field => ["file", "environmentId", "note", "selectedCases"].includes(field)),
      400, "INVALID_MULTIPART", "Field unggahan XLSX tidak valid atau berulang.");
  }
  const limit = isXlsx ? TESTING_XLSX_MAX_BYTES : TESTING_CSV_MAX_BYTES;
  assert(file.size <= limit, 413, "BODY_TOO_LARGE", isXlsx ? "File XLSX melebihi batas 3 MiB." : "File CSV melebihi batas 512 KiB.");
  assert(file.size > 0, 400, "INVALID_ARTIFACT", "File sumber kosong.");
  return isXlsx;
}

export async function previewTestingCsv(
  request: Request,
  client: SupabaseClient,
  config: AppConfig,
  ownerId: string,
  loadVersionBytes: VersionBytesLoader = defaultVersionBytesLoader,
  runtime?: StagingRuntimeOptions,
): Promise<TestingCsvPreviewResponse> {
  const contentType = request.headers.get("content-type") ?? "";
  if (/^multipart\/form-data\s*;/i.test(contentType)) {
    const raw = await boundedBytes(request, MULTIPART_TESTING_MAX_BYTES);
    const form = await timeStage("parse", () =>
      new Response(new Uint8Array(raw), { headers: { "Content-Type": contentType } }).formData())
      .catch(() => { throw new Fault(400, "INVALID_MULTIPART", "Form multipart tidak valid."); });
    const file = form.get("file");
    const envRaw = form.get("environmentId");
    assert(file instanceof File, 400, "INVALID_MULTIPART", "Kirim satu file CSV atau XLSX pada field file.");
    assert(envRaw === null || typeof envRaw === "string", 400, "INVALID_REQUEST", "environmentId tidak valid.");
    validateUploadedTestingFile(file, form);

    const { targetEnv, environments } = await resolveTargetEnvironment(
      client,
      envRaw ? envRaw.trim() : SYNTHETIC_ENVIRONMENT_ID,
      runtime,
    );
    const bytes = Buffer.from(await file.arrayBuffer());
    return (await previewUploadedTestingFile(file, bytes, targetEnv, environments)).preview;
  }

  const input = await body(request, previewJobVersionSchema);
  const { targetEnv, environments } = await resolveTargetEnvironment(client, input.environmentId, runtime);
  const artifact = await loadVersionBytes(client, config, ownerId, input.jobId, input.deliverableId, input.versionId);
  assert(artifact.kind === "test_case", 400, "INVALID_REQUEST", "Preview hanya mendukung deliverable Test Case (CSV/XLSX).");
  const source = await versionCsv(artifact);
  return timeStage("parse", () => validateAndPreviewCsv(source.csvText, source.fileName, "job_version", {
    environment: targetEnv,
    environments,
  }));
}

function resolveCasesForRun(
  preview: TestingCsvPreviewResponse,
  targetEnv: RegisteredTestEnvironment,
  customSelections?: Array<{ caseKey: string; scenarioId?: string | null; skip?: boolean }>,
) {
  const byKey = new Map(preview.cases.map(c => [c.caseKey, c]));
  const picks = customSelections ?? preview.cases.map(c => ({
    caseKey: c.caseKey,
    scenarioId: c.suggestedScenarioId,
    skip: false,
  }));

  return picks.map(selection => {
    const ref = byKey.get(selection.caseKey);
    assert(ref, 400, "INVALID_REQUEST", `Case "${selection.caseKey}" tidak ditemukan pada CSV sumber.`);
    const scenarioId = selection.scenarioId ?? null;
    let scenarioTitle = "";
    let actionPlan: StructuredFixturePlan | null = null;
    let stagingPlan: StagingReadonlyPlan | null = null;
    let translationReason = ref.blockReason;

    if (targetEnv.kind === "registered_staging") {
      if (scenarioId !== null) {
        const stgScenario = getApprovedStagingScenario(scenarioId);
        assert(stgScenario, 400, "INVALID_REQUEST", `Skenario "${scenarioId}" tidak termasuk dalam katalog skenario staging terdaftar.`);
        assert(ref.stagingPlan, 400, "INVALID_REQUEST", `Case "${selection.caseKey}" tidak memiliki rencana pemeriksaan staging baca-saja.`);
        scenarioTitle = stgScenario.title;
        stagingPlan = ref.stagingPlan;
        translationReason = "";
      }
    } else if (scenarioId === STRUCTURED_SCENARIO_ID) {
      assert(ref.actionPlan, 400, "INVALID_REQUEST", `Case "${selection.caseKey}" tidak memiliki rencana tindakan fixture tervalidasi.`);
      scenarioTitle = "Eksekusi langkah fungsional terstruktur (fixture proyek)";
      actionPlan = ref.actionPlan;
      translationReason = "";
    } else if (scenarioId !== null) {
      const scenario = getApprovedScenario(scenarioId);
      assert(scenario, 400, "INVALID_REQUEST", `Skenario "${scenarioId}" tidak terdaftar dalam katalog skenario yang disetujui.`);
      scenarioTitle = scenario.title;
      translationReason = "";
    }

    return {
      caseKey: ref.caseKey,
      caseTitle: ref.title,
      referenceExpected: ref.expected,
      scenarioId,
      scenarioTitle,
      actionPlan,
      stagingPlan,
      translationReason,
      skipRequested: Boolean(selection.skip),
    };
  });
}

export async function createAndRunTestingSession(
  request: Request,
  client: SupabaseClient,
  config: AppConfig,
  ownerId: string,
  idempotencyKey: string,
  loadVersionBytes: VersionBytesLoader = defaultVersionBytesLoader,
  runtime?: StagingRuntimeOptions,
): Promise<{ status: 200 | 201; payload: { run: TestingRun; replay: boolean } }> {
  const registry = runtime?.registry ?? readStagingRegistryConfig();
  const fetcher = runtime?.fetcher ?? defaultStagingPageFetcher;
  const contentType = request.headers.get("content-type") ?? "";
  const runnerSecret = runtime?.runnerSecret ?? process.env.QA_STAGING_RUNNER_SECRET;
  let createdRunId: string;
  let createdReplay: boolean;
  let targetEnv: RegisteredTestEnvironment;

  if (/^multipart\/form-data\s*;/i.test(contentType)) {
    const raw = await boundedBytes(request, MULTIPART_TESTING_MAX_BYTES);
    const form = await new Response(new Uint8Array(raw), { headers: { "Content-Type": contentType } }).formData()
      .catch(() => { throw new Fault(400, "INVALID_MULTIPART", "Form multipart tidak valid."); });
    const file = form.get("file");
    const envRaw = form.get("environmentId");
    const noteRaw = form.get("note");
    const selectedRaw = form.get("selectedCases");

    assert(file instanceof File, 400, "INVALID_MULTIPART", "Kirim satu file CSV atau XLSX pada field file.");
    assert(envRaw === null || typeof envRaw === "string", 400, "INVALID_REQUEST", "environmentId tidak valid.");
    assert(noteRaw === null || (typeof noteRaw === "string" && noteRaw.length <= 500), 400, "INVALID_REQUEST", "Catatan sesi maksimal 500 karakter.");
    const isXlsx = validateUploadedTestingFile(file, form);

    let customSelections: Array<{ caseKey: string; scenarioId?: string | null; skip?: boolean }> | undefined;
    if (selectedRaw !== null) {
      assert(typeof selectedRaw === "string", 400, "INVALID_MULTIPART", "selectedCases harus berupa JSON string.");
      let parsedJson: unknown;
      try {
        parsedJson = JSON.parse(selectedRaw);
      } catch {
        throw new Fault(400, "INVALID_REQUEST", "selectedCases bukan JSON yang valid.");
      }
      customSelections = parse(uploadedSelectedCasesSchema, parsedJson);
    }

    const resolvedEnv = await resolveTargetEnvironment(
      client,
      envRaw && envRaw.trim().length > 0 ? envRaw.trim() : SYNTHETIC_ENVIRONMENT_ID,
      { registry, fetcher },
    );
    targetEnv = resolvedEnv.targetEnv;
    if (targetEnv.kind === "registered_staging") {
      assert(runnerSecret && runnerSecret.length >= 32, 503, "RUNNER_UNAVAILABLE", "Kredensial runner staging belum dikonfigurasi.");
    }

    const bytes = Buffer.from(await file.arrayBuffer());
    const { csvText, preview } = await previewUploadedTestingFile(file, bytes, targetEnv, resolvedEnv.environments);
    if (!preview.valid) {
      const first = preview.errors[0];
      throw new Fault(
        422,
        "INVALID_CSV_STRUCTURE",
        first ? `${first.message} (baris ${first.row}, kolom ${first.column})` : "Struktur file CSV tidak valid.",
      );
    }

    const resolvedCases = resolveCasesForRun(preview, targetEnv, customSelections);
    const note = typeof noteRaw === "string" ? noteRaw.trim() : "";
    const fingerprint = sha256Hex(JSON.stringify({
      sourceKind: preview.sourceKind,
      environmentId: targetEnv.environmentId,
      fileName: preview.fileName,
      fileSha256: preview.fileSha256,
      note,
      selectedCases: resolvedCases.map(c => ({ caseKey: c.caseKey, scenarioId: c.scenarioId, skip: c.skipRequested })),
    }));

    const rpcArgs: Record<string, unknown> = {
      p_file_name: preview.fileName,
      p_size_bytes: preview.sizeBytes,
      p_sha256: preview.fileSha256,
      p_idempotency_key: idempotencyKey,
      p_fingerprint: fingerprint,
      p_note: note,
      p_cases: resolvedCases,
    };
    if (targetEnv.kind === "registered_staging") {
      rpcArgs.p_test_environment_id = targetEnv.environmentId;
    }

    if (isXlsx) {
      await storePrivateTestingWorkbook(client, sourceWorkbookPath(ownerId, preview.fileSha256), bytes, preview.fileSha256);
    } else {
      rpcArgs.p_raw_csv = csvText;
    }
    const created = await client.rpc(isXlsx ? "qa_create_uploaded_xlsx_test_run" : "qa_create_uploaded_test_run", rpcArgs);
    if (created.error) throw databaseFault(created.error);
    const createdData = created.data as { run: TestingRunRow; replay: boolean };
    createdRunId = createdData.run.run_id;
    createdReplay = Boolean(createdData.replay);
  } else {
    const input = await body(request, createTestingRunFromJobVersionSchema);
    const resolvedEnv = await resolveTargetEnvironment(client, input.environmentId, { registry, fetcher });
    targetEnv = resolvedEnv.targetEnv;
    if (targetEnv.kind === "registered_staging") {
      assert(runnerSecret && runnerSecret.length >= 32, 503, "RUNNER_UNAVAILABLE", "Kredensial runner staging belum dikonfigurasi.");
    }

    const artifact = await loadVersionBytes(client, config, ownerId, input.jobId, input.deliverableId, input.versionId);
    assert(artifact.kind === "test_case", 400, "INVALID_REQUEST", "Sesi pengujian hanya mendukung deliverable Test Case (CSV/XLSX).");
    const source = await versionCsv(artifact);
    const preview = validateAndPreviewCsv(source.csvText, source.fileName, "job_version", {
      environment: targetEnv,
      environments: resolvedEnv.environments,
    });
    if (!preview.valid) {
      const first = preview.errors[0];
      throw new Fault(
        422,
        "INVALID_CSV_STRUCTURE",
        first ? `${first.message} (baris ${first.row}, kolom ${first.column})` : "Struktur file CSV tidak valid.",
      );
    }
    const resolvedCases = resolveCasesForRun(preview, targetEnv, input.selectedCases);
    const fingerprint = sha256Hex(JSON.stringify({
      sourceKind: "job_version",
      environmentId: targetEnv.environmentId,
      jobId: input.jobId,
      deliverableId: input.deliverableId,
      versionId: input.versionId,
      note: input.note,
      selectedCases: resolvedCases.map(c => ({ caseKey: c.caseKey, scenarioId: c.scenarioId, skip: c.skipRequested })),
    }));

    const rpcArgs: Record<string, unknown> = {
      p_job: input.jobId,
      p_deliverable: input.deliverableId,
      p_version: input.versionId,
      p_idempotency_key: idempotencyKey,
      p_fingerprint: fingerprint,
      p_note: input.note,
      p_cases: resolvedCases,
    };
    if (targetEnv.kind === "registered_staging") {
      rpcArgs.p_test_environment_id = targetEnv.environmentId;
    }

    const created = await client.rpc("qa_create_test_run", rpcArgs);
    if (created.error) throw databaseFault(created.error);
    const createdData = created.data as { run: TestingRunRow; replay: boolean };
    createdRunId = createdData.run.run_id;
    createdReplay = Boolean(createdData.replay);
  }

  if (targetEnv.kind === "registered_staging") {
    const runnerToken = randomBytes(32).toString("hex");
    const runnerTokenHash = sha256Hex(runnerToken);

    const claimed = await client.rpc("qa_claim_staging_testing_run", {
      p_run: createdRunId,
      p_runner_token_hash: runnerTokenHash,
      p_runner_secret: runnerSecret,
    });
    if (claimed.error) throw databaseFault(claimed.error);

    const claimData = claimed.data as {
      run: TestingRunRow;
      environment?: TestEnvironmentRow;
      cases: TestingRunCaseRow[];
      bugDrafts?: BugReportDraftRow[];
      replay: boolean;
      claimed: boolean;
    };

    if (claimData.replay || !claimData.claimed) {
      return {
        status: 200,
        payload: {
          run: testingRunDto(claimData.run, claimData.cases, claimData.bugDrafts ?? []),
          replay: true,
        },
      };
    }

    const claimEnv = claimData.environment ?? null;
    const resolution = resolveEnvironmentStagingTarget({
      originUrl: claimEnv?.origin_url ?? targetEnv.originUrl,
      entryPath: claimEnv?.entry_path ?? targetEnv.entryPath,
      entryMarker: claimEnv?.entry_marker ?? targetEnv.entryMarker,
      routes: claimEnv?.routes_json ?? targetEnv.routes,
    }, registry);
    const stagingInputs = claimData.cases.map(c => {
      const { stagingPlan } = splitStoredPlan(c.action_plan);
      return {
        caseKey: c.case_key,
        scenarioId: c.scenario_id,
        skipRequested: c.skip_requested,
        referenceExpected: c.reference_expected,
        stagingPlan,
        translationReason: c.translation_reason ?? "",
      };
    });

    const rawResults = await executeRegisteredStagingCases({
      target: resolution.target,
      invalidMessage: resolution.message,
      cases: stagingInputs,
      fetcher,
    });

    const validatedBatch = automationQaStructuredResultSchema.parse({
      schemaVersion: 1,
      runId: createdRunId,
      environmentId: targetEnv.environmentId,
      results: rawResults,
    });
    const normalized = normalizeAutomationQaResults(validatedBatch);

    const completed = await client.rpc("qa_complete_staging_testing_run", {
      p_run: createdRunId,
      p_runner_token: runnerToken,
      p_results: normalized,
    });
    if (completed.error) throw databaseFault(completed.error);

    const compData = completed.data as {
      run: TestingRunRow;
      cases: TestingRunCaseRow[];
      bugDrafts?: BugReportDraftRow[];
      replay: boolean;
    };
    const replay = createdReplay || Boolean(compData.replay);
    return {
      status: replay ? 200 : 201,
      payload: {
        run: testingRunDto(compData.run, compData.cases, compData.bugDrafts ?? []),
        replay,
      },
    };
  }

  // Jalur fixture sintetis in-process (dipertahankan utuh).
  const executed = await client.rpc("qa_execute_testing_run", { p_run: createdRunId });
  if (executed.error) throw databaseFault(executed.error);
  const execData = executed.data as {
    run: TestingRunRow;
    cases: TestingRunCaseRow[];
    bugDrafts?: BugReportDraftRow[];
    replay: boolean;
  };
  const replay = createdReplay || Boolean(execData.replay);
  return {
    status: replay ? 200 : 201,
    payload: {
      run: testingRunDto(execData.run, execData.cases, execData.bugDrafts ?? []),
      replay,
    },
  };
}

export async function listTestingRunRows(client: SupabaseClient): Promise<TestingRun[]> {
  const { data, error } = await client.from("qa_test_runs")
    .select(runColumns)
    .order("created_at", { ascending: false })
    .order("run_id", { ascending: false })
    .limit(50);
  if (error) throw databaseFault(error);
  return ((data ?? []) as unknown as TestingRunRow[]).map(row => testingRunDto(row));
}

export async function listTestingRuns(
  client: SupabaseClient,
  runtime?: StagingRuntimeOptions,
) {
  const [envList, runs] = await Promise.all([
    listTestingEnvironments(client, runtime),
    listTestingRunRows(client),
  ]);
  return {
    runs,
    selectedEnvironmentId: envList.selectedEnvironmentId,
    environments: envList.environments,
    scenarios: listApprovedScenarios(),
    stagingScenarios: listApprovedStagingScenarios(),
  };
}

export async function getTestingRun(client: SupabaseClient, runId: string): Promise<{ run: TestingRun }> {
  const [
    { data: runRow, error: runError },
    { data: caseRows, error: caseError },
    { data: links, error: linkError },
  ] = await Promise.all([
    client.from("qa_test_runs").select(runColumns).eq("run_id", runId).maybeSingle(),
    client.from("qa_test_run_cases").select(caseColumns).eq("run_id", runId).order("case_index", { ascending: true }),
    client.from("qa_bug_report_draft_links").select("bug_draft_id,run_case_id").eq("run_id", runId),
  ]);
  if (runError) throw databaseFault(runError);
  if (caseError) throw databaseFault(caseError);
  if (linkError) throw databaseFault(linkError);
  assert(runRow, 404, "TEST_RUN_NOT_FOUND", "Sesi pengujian tidak ditemukan.");

  const linkRows = (links ?? []) as Array<{ bug_draft_id: string; run_case_id: string }>;
  const bugDraftByCaseId = new Map(linkRows.map(l => [l.run_case_id, l.bug_draft_id]));
  const draftIds = [...new Set(linkRows.map(l => l.bug_draft_id))];

  let bugDraftRows: BugReportDraftRow[] = [];
  if (draftIds.length > 0) {
    const { data: drafts, error: draftError } = await client.from("qa_bug_report_drafts")
      .select(bugDraftColumns)
      .in("bug_draft_id", draftIds)
      .order("updated_at", { ascending: false });
    if (draftError) throw databaseFault(draftError);
    bugDraftRows = (drafts ?? []) as unknown as BugReportDraftRow[];
  }

  return {
    run: testingRunDto(
      runRow as unknown as TestingRunRow,
      (caseRows ?? []) as unknown as TestingRunCaseRow[],
      bugDraftRows,
      bugDraftByCaseId,
    ),
  };
}

async function loadSourceCsvForRun(
  client: SupabaseClient,
  config: AppConfig,
  ownerId: string,
  run: TestingRun,
  loadVersionBytes: VersionBytesLoader,
): Promise<{ fileName: string; csvText: string }> {
  assert(!run.fileName.toLowerCase().endsWith(".xlsx"), 409, "CSV_SOURCE_UNAVAILABLE", "Sumber sesi berupa workbook XLSX.");
  if (run.sourceKind === "uploaded_csv" && run.csvSourceId) {
    const { data, error } = await client.from("qa_testing_csv_sources")
      .select("file_name,raw_csv")
      .eq("source_id", run.csvSourceId)
      .maybeSingle<{ file_name: string; raw_csv: string }>();
    if (error) throw databaseFault(error);
    assert(data, 404, "ARTIFACT_NOT_FOUND", "File CSV sumber sesi tidak ditemukan.");
    return { fileName: data.file_name, csvText: data.raw_csv };
  }
  assert(run.jobId && run.deliverableId && run.versionId, 404, "ARTIFACT_NOT_FOUND", "Versi CSV sumber sesi tidak ditemukan.");
  const artifact = await loadVersionBytes(client, config, ownerId, run.jobId, run.deliverableId, run.versionId);
  return { fileName: artifact.fileName, csvText: decodeUtf8Strict(artifact.bytes) };
}

export async function exportTestingRunCsv(
  client: SupabaseClient,
  config: AppConfig,
  ownerId: string,
  runId: string,
  loadVersionBytes: VersionBytesLoader = defaultVersionBytesLoader,
): Promise<Response> {
  const { run } = await getTestingRun(client, runId);
  const { fileName, csvText } = await loadSourceCsvForRun(client, config, ownerId, run, loadVersionBytes);
  const exported = buildResultExportCsv(csvText, (run.cases ?? []).map(c => ({
    caseKey: c.caseKey,
    status: c.status,
    scenarioId: c.scenarioId,
    actual: c.actual,
    blockReason: c.blockReason,
    evidenceSummary: c.evidenceSummary,
    bugDraftId: c.bugDraftId,
    durationMs: c.durationMs,
    finishedAt: c.finishedAt,
  })));
  const bytes = Buffer.from(exported, "utf8");
  const base = fileName.replace(/\.csv$/i, "");
  const outName = `${base}_tested_${run.runId.slice(0, 8)}.csv`;
  return new Response(new Uint8Array(bytes), {
    status: 200,
    headers: {
      "Cache-Control": "private, no-store",
      "Content-Type": "text/csv; charset=utf-8",
      "Content-Length": String(bytes.length),
      "Content-Disposition": `attachment; filename="${outName}"`,
      "X-Content-Type-Options": "nosniff",
    },
  });
}

export async function downloadTestingRunSourceCsv(
  client: SupabaseClient,
  config: AppConfig,
  ownerId: string,
  runId: string,
  loadVersionBytes: VersionBytesLoader = defaultVersionBytesLoader,
): Promise<Response> {
  const { run } = await getTestingRun(client, runId);
  const { fileName, csvText } = await loadSourceCsvForRun(client, config, ownerId, run, loadVersionBytes);
  const bytes = Buffer.from(csvText, "utf8");
  return new Response(new Uint8Array(bytes), {
    status: 200,
    headers: {
      "Cache-Control": "private, no-store",
      "Content-Type": "text/csv; charset=utf-8",
      "Content-Length": String(bytes.length),
      "Content-Disposition": `attachment; filename="${fileName}"`,
      "X-Content-Type-Options": "nosniff",
    },
  });
}

export async function listBugReportDrafts(client: SupabaseClient) {
  const { data, error } = await client.from("qa_bug_report_drafts")
    .select(bugDraftColumns)
    .order("updated_at", { ascending: false })
    .order("bug_draft_id", { ascending: false })
    .limit(100);
  if (error) throw databaseFault(error);
  return {
    bugDrafts: ((data ?? []) as unknown as BugReportDraftRow[]).map(row => bugDraftDto(row)),
  };
}

export async function getBugReportDraft(client: SupabaseClient, bugDraftId: string): Promise<{ bugDraft: BugReportDraft }> {
  const [{ data: row, error: draftError }, { data: links, error: linkError }] = await Promise.all([
    client.from("qa_bug_report_drafts").select(bugDraftColumns).eq("bug_draft_id", bugDraftId).maybeSingle(),
    client.from("qa_bug_report_draft_links").select("run_id").eq("bug_draft_id", bugDraftId).order("linked_at", { ascending: false }),
  ]);
  if (draftError) throw databaseFault(draftError);
  if (linkError) throw databaseFault(linkError);
  assert(row, 404, "BUG_DRAFT_NOT_FOUND", "Draf Bug Report tidak ditemukan.");
  const linkedRunIds = [...new Set(((links ?? []) as Array<{ run_id: string }>).map(l => l.run_id))];
  return { bugDraft: bugDraftDto(row as unknown as BugReportDraftRow, linkedRunIds) };
}
