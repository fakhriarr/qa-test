import "./only";
import { createHash } from "node:crypto";
import type { SupabaseClient } from "@supabase/supabase-js";
import {
  STRUCTURED_SCENARIO_ID,
  TESTING_CSV_MAX_BYTES,
  createTestingRunFromJobVersionSchema,
  previewJobVersionSchema,
  uploadedSelectedCasesSchema,
  type BugReportDraft,
  type ExistingTestCaseVersionOption,
  type StructuredFixturePlan,
  type TestingCatalogResponse,
  type TestingCsvPreviewResponse,
  type TestingRun,
  type TestingRunCase,
  type TestingSourceKind,
} from "../contracts/testing";
import type { TestRunCaseStatus, TestRunStatus } from "../contracts/test-runs";
import { readVerifiedArtifactVersionBytes } from "./artifacts";
import { body, boundedBytes, parse } from "./boundary";
import type { AppConfig } from "./config";
import { databaseFault } from "./database-errors";
import { assert, Fault } from "./errors";
import type { VersionBytesLoader } from "./test-runs";
import { getApprovedScenario, listApprovedScenarios } from "./test-scenarios";
import {
  REGISTERED_TEST_ENVIRONMENTS,
  buildResultExportCsv,
  validateAndPreviewCsv,
} from "./testing-csv";

const MULTIPART_TESTING_MAX_BYTES = TESTING_CSV_MAX_BYTES + 32_768;

type TestingRunRow = {
  run_id: string;
  source_kind: TestingSourceKind;
  csv_source_id: string | null;
  job_id: string | null;
  execution_id: string | null;
  deliverable_id: string | null;
  version_id: string | null;
  version_number: number;
  file_name: string;
  file_sha256: string;
  mode: "limited_functional_fixture";
  environment: "synthetic_fixture";
  status: TestRunStatus;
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
  block_reason: string;
  bug_draft_id?: string | null;
  action_plan?: StructuredFixturePlan | null;
  translation_reason?: string;
  duration_ms: number | null;
  started_at: string | null;
  finished_at: string | null;
};

type BugReportDraftRow = {
  bug_draft_id: string;
  fingerprint: string;
  status: "draft";
  environment: "synthetic_fixture";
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

const runColumns = [
  "run_id", "source_kind", "csv_source_id", "job_id", "execution_id",
  "deliverable_id", "version_id", "version_number", "file_name", "file_sha256",
  "mode", "environment", "status", "note", "total_cases", "passed_cases",
  "failed_cases", "blocked_cases", "skipped_cases", "started_at", "finished_at",
  "created_at", "updated_at",
].join(",");

const caseColumns = [
  "run_case_id", "case_index", "case_key", "case_title", "reference_expected",
  "scenario_id", "scenario_title", "skip_requested", "status", "expected_text",
  "actual_text", "evidence_summary", "block_reason", "action_plan", "translation_reason",
  "duration_ms", "started_at", "finished_at",
].join(",");

const bugDraftColumns = [
  "bug_draft_id", "fingerprint", "status", "environment", "case_key",
  "scenario_id", "title", "expected_text", "actual_text", "evidence_summary",
  "first_run_id", "latest_run_id", "occurrence_count", "created_at", "updated_at",
].join(",");

function bugDraftDto(row: BugReportDraftRow, linkedRunIds?: string[]): BugReportDraft {
  const dto: BugReportDraft = {
    bugDraftId: row.bug_draft_id,
    fingerprint: row.fingerprint,
    status: row.status,
    environment: row.environment,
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

function runCaseDto(row: TestingRunCaseRow, bugDraftByCaseId?: Map<string, string>): TestingRunCase {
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
    blockReason: row.block_reason,
    bugDraftId: row.bug_draft_id ?? bugDraftByCaseId?.get(row.run_case_id) ?? null,
    actionPlan: row.action_plan ?? null,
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
    jobId: row.job_id ?? null,
    executionId: row.execution_id ?? null,
    deliverableId: row.deliverable_id ?? null,
    versionId: row.version_id ?? null,
    versionNumber: row.version_number,
    fileName: row.file_name,
    fileSha256: row.file_sha256,
    mode: row.mode,
    environment: row.environment,
    status: row.status,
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

export async function getTestingCatalog(client: SupabaseClient): Promise<TestingCatalogResponse> {
  const [{ data: artifacts, error: artError }, { data: versions, error: verError }, { data: jobs, error: jobError }] = await Promise.all([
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
    environments: [...REGISTERED_TEST_ENVIRONMENTS],
    scenarios: listApprovedScenarios(),
    existingSources,
  };
}

export async function previewTestingCsv(
  request: Request,
  client: SupabaseClient,
  config: AppConfig,
  ownerId: string,
  loadVersionBytes: VersionBytesLoader = readVerifiedArtifactVersionBytes,
): Promise<TestingCsvPreviewResponse> {
  const contentType = request.headers.get("content-type") ?? "";
  if (/^multipart\/form-data\s*;/i.test(contentType)) {
    const raw = await boundedBytes(request, MULTIPART_TESTING_MAX_BYTES);
    const form = await new Response(new Uint8Array(raw), { headers: { "Content-Type": contentType } }).formData()
      .catch(() => { throw new Fault(400, "INVALID_MULTIPART", "Form multipart tidak valid."); });
    const file = form.get("file");
    assert(file instanceof File, 400, "INVALID_MULTIPART", "Kirim satu file CSV pada field file.");
    assert(file.size <= TESTING_CSV_MAX_BYTES, 413, "BODY_TOO_LARGE", "File CSV melebihi batas 512 KiB.");
    assert(file.size > 0, 400, "INVALID_ARTIFACT", "File CSV kosong.");
    const bytes = Buffer.from(await file.arrayBuffer());
    const csvText = decodeUtf8Strict(bytes);
    return validateAndPreviewCsv(csvText, file.name, "uploaded_csv");
  }

  const input = await body(request, previewJobVersionSchema);
  const artifact = await loadVersionBytes(client, config, ownerId, input.jobId, input.deliverableId, input.versionId);
  assert(artifact.kind === "test_case", 400, "INVALID_REQUEST", "Preview hanya mendukung deliverable Test Case (CSV).");
  const csvText = decodeUtf8Strict(artifact.bytes);
  return validateAndPreviewCsv(csvText, artifact.fileName, "job_version");
}

function resolveCasesForRun(
  preview: TestingCsvPreviewResponse,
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
    let translationReason = ref.blockReason;

    if (scenarioId === STRUCTURED_SCENARIO_ID) {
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
  loadVersionBytes: VersionBytesLoader = readVerifiedArtifactVersionBytes,
): Promise<{ status: 200 | 201; payload: { run: TestingRun; replay: boolean } }> {
  const contentType = request.headers.get("content-type") ?? "";
  let createdRunId: string;
  let createdReplay: boolean;

  if (/^multipart\/form-data\s*;/i.test(contentType)) {
    const raw = await boundedBytes(request, MULTIPART_TESTING_MAX_BYTES);
    const form = await new Response(new Uint8Array(raw), { headers: { "Content-Type": contentType } }).formData()
      .catch(() => { throw new Fault(400, "INVALID_MULTIPART", "Form multipart tidak valid."); });
    const file = form.get("file");
    const envRaw = form.get("environmentId");
    const noteRaw = form.get("note");
    const selectedRaw = form.get("selectedCases");

    assert(file instanceof File, 400, "INVALID_MULTIPART", "Kirim satu file CSV pada field file.");
    assert(envRaw === null || envRaw === "synthetic_fixture", 400, "INVALID_REQUEST", "Environment uji yang dipilih belum terdaftar.");
    assert(noteRaw === null || (typeof noteRaw === "string" && noteRaw.length <= 500), 400, "INVALID_REQUEST", "Catatan sesi maksimal 500 karakter.");
    assert(file.size <= TESTING_CSV_MAX_BYTES, 413, "BODY_TOO_LARGE", "File CSV melebihi batas 512 KiB.");
    assert(file.size > 0, 400, "INVALID_ARTIFACT", "File CSV kosong.");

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

    const bytes = Buffer.from(await file.arrayBuffer());
    const csvText = decodeUtf8Strict(bytes);
    const preview = validateAndPreviewCsv(csvText, file.name, "uploaded_csv");
    if (!preview.valid) {
      const first = preview.errors[0];
      throw new Fault(
        422,
        "INVALID_CSV_STRUCTURE",
        first ? `${first.message} (baris ${first.row}, kolom ${first.column})` : "Struktur file CSV tidak valid.",
      );
    }

    const resolvedCases = resolveCasesForRun(preview, customSelections);
    const note = typeof noteRaw === "string" ? noteRaw.trim() : "";
    const fingerprint = sha256Hex(JSON.stringify({
      sourceKind: "uploaded_csv",
      fileName: preview.fileName,
      fileSha256: preview.fileSha256,
      note,
      selectedCases: resolvedCases.map(c => ({ caseKey: c.caseKey, scenarioId: c.scenarioId, skip: c.skipRequested })),
    }));

    const created = await client.rpc("qa_create_uploaded_test_run", {
      p_file_name: preview.fileName,
      p_size_bytes: preview.sizeBytes,
      p_sha256: preview.fileSha256,
      p_raw_csv: csvText,
      p_idempotency_key: idempotencyKey,
      p_fingerprint: fingerprint,
      p_note: note,
      p_cases: resolvedCases,
    });
    if (created.error) throw databaseFault(created.error);
    const createdData = created.data as { run: TestingRunRow; replay: boolean };
    createdRunId = createdData.run.run_id;
    createdReplay = Boolean(createdData.replay);
  } else {
    const input = await body(request, createTestingRunFromJobVersionSchema);
    const artifact = await loadVersionBytes(client, config, ownerId, input.jobId, input.deliverableId, input.versionId);
    assert(artifact.kind === "test_case", 400, "INVALID_REQUEST", "Sesi pengujian hanya mendukung deliverable Test Case (CSV).");
    const csvText = decodeUtf8Strict(artifact.bytes);
    const preview = validateAndPreviewCsv(csvText, artifact.fileName, "job_version");
    if (!preview.valid) {
      const first = preview.errors[0];
      throw new Fault(
        422,
        "INVALID_CSV_STRUCTURE",
        first ? `${first.message} (baris ${first.row}, kolom ${first.column})` : "Struktur file CSV tidak valid.",
      );
    }
    const resolvedCases = resolveCasesForRun(preview, input.selectedCases);
    const fingerprint = sha256Hex(JSON.stringify({
      sourceKind: "job_version",
      jobId: input.jobId,
      deliverableId: input.deliverableId,
      versionId: input.versionId,
      note: input.note,
      selectedCases: resolvedCases.map(c => ({ caseKey: c.caseKey, scenarioId: c.scenarioId, skip: c.skipRequested })),
    }));

    const created = await client.rpc("qa_create_test_run", {
      p_job: input.jobId,
      p_deliverable: input.deliverableId,
      p_version: input.versionId,
      p_idempotency_key: idempotencyKey,
      p_fingerprint: fingerprint,
      p_note: input.note,
      p_cases: resolvedCases,
    });
    if (created.error) throw databaseFault(created.error);
    const createdData = created.data as { run: TestingRunRow; replay: boolean };
    createdRunId = createdData.run.run_id;
    createdReplay = Boolean(createdData.replay);
  }

  // Trigger trusted DB-boundary runner immediately (one-click "Unggah & jalankan").
  // No client-supplied outcomes are ever sent; re-executing a completed run is idempotent.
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

export async function listTestingRuns(client: SupabaseClient) {
  const { data, error } = await client.from("qa_test_runs")
    .select(runColumns)
    .order("created_at", { ascending: false })
    .order("run_id", { ascending: false })
    .limit(50);
  if (error) throw databaseFault(error);
  return {
    runs: ((data ?? []) as unknown as TestingRunRow[]).map(row => testingRunDto(row)),
    environments: [...REGISTERED_TEST_ENVIRONMENTS],
    scenarios: listApprovedScenarios(),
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
  loadVersionBytes: VersionBytesLoader = readVerifiedArtifactVersionBytes,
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
  loadVersionBytes: VersionBytesLoader = readVerifiedArtifactVersionBytes,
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
