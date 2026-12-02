import "./only";
import type { SupabaseClient } from "@supabase/supabase-js";
import type { DeliverableVersion } from "../contracts/requests";
import { artifactVersionDownloadPath, downloadArtifact, issueArtifactRevisionGrant, readVerifiedArtifactVersionBytes, uploadArtifactRevision } from "./artifacts";
import type { AppConfig } from "./config";
import { databaseFault } from "./database-errors";
import { assert, Fault } from "./errors";
import { getTestingRun } from "./testing";
import { checkXlsxArchive, renderXlsxResults } from "./testing-xlsx";
import { privateWorkbookResponse, readPrivateTestingWorkbook, resultWorkbookPath, sourceWorkbookPath, storePrivateTestingWorkbook } from "./testing-xlsx-storage";
import type { TestingRun } from "../contracts/testing";
import type { ExecutedWorkbookResult } from "./testing-workbook-model";

type StoredVersion = { version_id: string; version_number: number; file_name: string; size_bytes: number; sha256: string; document_status: "draft" | "final"; revision_note: string; ready_at: string };
const versionColumns = "version_id,version_number,file_name,size_bytes,sha256,document_status,revision_note,ready_at";
const noteFor = (runId: string) => `Hasil run pengujian ${runId}`;

async function findResultVersion(client: SupabaseClient, ownerId: string, jobId: string, deliverableId: string, runId: string) {
  const { data, error } = await client.from("qa_artifact_versions").select(versionColumns)
    .eq("owner_id", ownerId).eq("job_id", jobId).eq("deliverable_id", deliverableId)
    .eq("revision_note", noteFor(runId)).not("ready_at", "is", null)
    .order("version_number", { ascending: false }).limit(1).maybeSingle<StoredVersion>();
  if (error) throw databaseFault(error);
  return data;
}

const dto = (v: StoredVersion, jobId: string, deliverableId: string, runId: string) => ({
  jobId, deliverableId, runId,
  versionId: v.version_id, versionNumber: v.version_number, fileName: v.file_name,
  sizeBytes: v.size_bytes, sha256: v.sha256, documentStatus: v.document_status, readyAt: v.ready_at,
  downloadUrl: artifactVersionDownloadPath(jobId, deliverableId, v.version_id),
  runDownloadUrl: `/api/v1/testing/runs/${runId}/export.xlsx`,
});

function dashboardSource(run: TestingRun) {
  assert(run.sourceKind === "job_version" && run.jobId && run.deliverableId && run.versionId && run.fileName.toLowerCase().endsWith(".xlsx"),
    409, "XLSX_SOURCE_UNAVAILABLE", "Sumber run bukan workbook XLSX.");
  return { jobId: run.jobId, deliverableId: run.deliverableId, versionId: run.versionId };
}

async function readUploadedSource(client: SupabaseClient, ownerId: string, run: TestingRun) {
  assert(run.sourceKind === "uploaded_xlsx", 409, "XLSX_SOURCE_UNAVAILABLE", "Sumber run bukan unggahan XLSX.");
  const bytes = await readPrivateTestingWorkbook(client, sourceWorkbookPath(ownerId, run.fileSha256), run.fileSha256);
  assert(bytes, 404, "ARTIFACT_NOT_FOUND", "Workbook sumber tidak ditemukan.");
  return bytes;
}

export async function downloadUploadedTestingWorkbook(client: SupabaseClient, ownerId: string, runId: string) {
  const { run } = await getTestingRun(client, runId);
  return privateWorkbookResponse(await readUploadedSource(client, ownerId, run), run.fileName);
}

function executedWorkbookResults(run: TestingRun): ExecutedWorkbookResult[] {
  assert(run.status === "completed", 409, "RUN_NOT_COMPLETED", "Run belum selesai.");
  const results = (run.cases ?? [])
    .filter(c => (c.status === "passed" || c.status === "failed") && c.actual.trim() && c.evidenceSummary.trim())
    .map(c => ({
      key: c.caseKey, status: c.status as "passed" | "failed", actual: c.actual,
      evidence: `run=${run.runId};case=${c.runCaseId};scenario=${c.scenarioId ?? "none"};env=${run.environment}`,
    }));
  assert(results.length > 0, 409, "NO_EXECUTED_RESULTS", "Run tidak memiliki hasil passed/failed dengan bukti untuk ditulis.");
  return results;
}

async function renderResult(bytes: Buffer, sha256: string, results: ExecutedWorkbookResult[], stableDate?: Date) {
  try {
    const rendered = await renderXlsxResults(bytes, sha256, results, stableDate);
    checkXlsxArchive(rendered.bytes);
    return rendered;
  } catch {
    throw new Fault(422, "XLSX_RESULT_REJECTED", "Hasil tidak dapat ditulis ke workbook (sel hasil sudah terisi, ukuran hasil berlebih, atau workbook tidak didukung).");
  }
}

const resultName = (run: TestingRun) => `${run.fileName.replace(/\.xlsx$/i, "").slice(0, 90)}_tested_${run.runId.slice(0, 8)}.xlsx`;

async function uploadedResult(client: SupabaseClient, ownerId: string, run: TestingRun) {
  const results = executedWorkbookResults(run);
  const source = await readUploadedSource(client, ownerId, run);
  // Verify the immutable result against bytes generated from trusted run rows.
  const rendered = await renderResult(source, run.fileSha256, results, new Date(run.finishedAt ?? run.createdAt));
  return { ...rendered, path: resultWorkbookPath(ownerId, run.runId), fileName: resultName(run) };
}

// Creates (once per run) a NEW artifact version from the verified XLSX source plus executed results. Source version is never rewritten.
export async function exportTestingRunXlsx(client: SupabaseClient, config: AppConfig, ownerId: string, runId: string) {
  const { run } = await getTestingRun(client, runId);
  if (run.sourceKind === "uploaded_xlsx") {
    const result = await uploadedResult(client, ownerId, run);
    const replay = await storePrivateTestingWorkbook(client, result.path, result.bytes, result.sha256);
    const downloadUrl = `/api/v1/testing/runs/${runId}/export.xlsx`;
    return { status: replay ? 200 as const : 201 as const, payload: { replay, version: {
      jobId: null, deliverableId: null, runId, versionId: runId, versionNumber: 2,
      fileName: result.fileName, sizeBytes: result.bytes.length, sha256: result.sha256,
      documentStatus: "draft" as const, downloadUrl, runDownloadUrl: downloadUrl,
    } } };
  }

  const { jobId, deliverableId, versionId } = dashboardSource(run);
  const existing = await findResultVersion(client, ownerId, jobId, deliverableId, runId);
  if (existing) return { status: 200 as const, payload: { version: dto(existing, jobId, deliverableId, runId), replay: true } };

  const results = executedWorkbookResults(run);
  const source = await readVerifiedArtifactVersionBytes(client, config, ownerId, jobId, deliverableId, versionId);
  assert(source.kind === "test_case" && source.fileName.toLowerCase().endsWith(".xlsx"), 409, "XLSX_SOURCE_UNAVAILABLE", "Sumber run bukan workbook XLSX.");
  assert(source.sha256 === run.fileSha256, 409, "SOURCE_CHANGED", "Hash sumber tidak cocok dengan run.");

  const rendered = await renderResult(source.bytes, source.sha256, results, new Date(run.finishedAt ?? run.createdAt));
  const fileName = resultName(run);
  const { grant } = await issueArtifactRevisionGrant(client, config, jobId, deliverableId);
  const form = new FormData();
  form.set("file", new File([new Uint8Array(rendered.bytes)], fileName, { type: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" }));
  form.set("sha256", rendered.sha256);
  form.set("documentStatus", "draft");
  form.set("revisionNote", noteFor(run.runId));
  const upload = await uploadArtifactRevision(
    new Request(grant.uploadUrl, { method: "POST", headers: { authorization: `Bearer ${grant.uploadToken}` }, body: form }),
    config, jobId, grant.executionId, deliverableId,
  );
  const v = upload.payload.version as DeliverableVersion;
  return { status: upload.status, payload: { version: { jobId, deliverableId, runId, ...v, runDownloadUrl: `/api/v1/testing/runs/${runId}/export.xlsx` }, replay: upload.payload.replay } };
}

export async function downloadTestingRunXlsx(client: SupabaseClient, config: AppConfig, ownerId: string, runId: string) {
  const { run } = await getTestingRun(client, runId);
  if (run.sourceKind === "uploaded_xlsx") {
    const result = await uploadedResult(client, ownerId, run);
    const bytes = await readPrivateTestingWorkbook(client, result.path, result.sha256);
    assert(bytes, 404, "RESULT_VERSION_NOT_FOUND", "Hasil XLSX belum dibuat untuk run ini.");
    return privateWorkbookResponse(bytes, result.fileName);
  }

  const { jobId, deliverableId } = dashboardSource(run);
  const existing = await findResultVersion(client, ownerId, jobId, deliverableId, runId);
  assert(existing, 404, "RESULT_VERSION_NOT_FOUND", "Hasil XLSX belum dibuat untuk run ini.");
  return downloadArtifact(client, config, ownerId, jobId, deliverableId, existing.version_id);
}
