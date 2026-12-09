import "./only";
import { createHash } from "node:crypto";
import { z } from "zod";
import type { SupabaseClient } from "@supabase/supabase-js";
import { automationCallback, automationOptions, type AutomationOptions } from "../contracts/automation";
import { uuidSchema } from "../contracts";
import { createPublicClient } from "./auth";
import { body, boundedBytes, parse, rawJsonBody } from "./boundary";
import { readWebhookConfig, type AppConfig } from "./config";
import { databaseFault } from "./database-errors";
import { Fault, assert } from "./errors";
import { readVerifiedArtifactVersionBytes, issueArtifactRevisionGrant, uploadArtifactRevision } from "./artifacts";
import { validateAndPreviewCsv } from "./testing-csv";
import { sourceWorkbookPath, storePrivateTestingWorkbook } from "./testing-xlsx-storage";
import { versionCsv, getTestingRun } from "./testing";
import { sanitizeRegistryOrigin } from "./testing-staging";
import { AUTOMATION_ARTIFACT_LIMIT, validateAutomationArtifact, type AutomationArtifactKind } from "./automation-artifacts";
import { automationTokens, requireAutomationToken, sendAutomationDispatch, verifyAutomationCallback, verifyAutomationSource } from "./automation-webhook";

const sha = (bytes: Buffer | string) => createHash("sha256").update(bytes).digest("hex");
const bucket = "qa-automation-artifacts";
const selection = z.array(z.strictObject({ caseKey: z.string().min(1).max(120), skip: z.boolean().default(false) })).min(1).max(200)
  .refine(items => new Set(items.map(item => item.caseKey)).size === items.length);
const common = z.strictObject({ mode: z.literal("openbot_playwright"), options: automationOptions,
  selectedCases: selection.optional(), note: z.string().max(500).default("") });
const jobSource = common.extend({ sourceKind: z.literal("job_version"), jobId: uuidSchema, deliverableId: uuidSchema, versionId: uuidSchema });

async function rpc(client: SupabaseClient, name: string, args: Record<string, unknown>) {
  const { data, error } = await client.rpc(name, args);
  if (error) throw databaseFault(error);
  return data;
}
function credential() {
  const secret = process.env.QA_STAGING_RUNNER_SECRET;
  assert(secret && secret.length >= 32, 503, "RUNNER_UNAVAILABLE", "Kredensial runner belum tersedia.");
  return secret;
}
function jsonField(value: FormDataEntryValue | null) {
  if (value === null) return undefined;
  try { if (typeof value === "string") return JSON.parse(value); } catch { /* Invalid metadata. */ }
  throw new Fault(400, "INVALID_REQUEST", "Metadata unggahan tidak valid.");
}
async function multipart(request: Request, limit: number, allowed: string[]) {
  const type = request.headers.get("content-type") ?? "";
  assert(/^multipart\/form-data\s*;/i.test(type), 415, "INVALID_MULTIPART", "Gunakan multipart/form-data.");
  const bytes = await boundedBytes(request, limit + 65536);
  const form = await new Response(new Uint8Array(bytes), { headers: { "content-type": type } }).formData()
    .catch(() => { throw new Fault(400, "INVALID_MULTIPART", "Data unggahan tidak valid."); });
  const keys = [...form.keys()];
  assert(keys.every(key => allowed.includes(key)) && new Set(keys).size === keys.length, 400, "INVALID_MULTIPART", "Field asing atau berulang.");
  return form;
}

export async function createAutomationRun(request: Request, client: SupabaseClient, config: AppConfig, ownerId: string, key: string) {
  const secret = credential();
  readWebhookConfig();
  let input: z.infer<typeof common>;
  let source: { kind: "job_version" | "uploaded_csv" | "uploaded_xlsx"; jobId?: string; deliverableId?: string; versionId?: string };
  let fileName: string, bytes: Buffer;
  if (request.headers.get("content-type")?.startsWith("multipart/form-data")) {
    const form = await multipart(request, 3 * 1024 * 1024, ["file","mode","options","selectedCases","note"]);
    input = parse(common, { mode: form.get("mode"), options: jsonField(form.get("options")),
      selectedCases: jsonField(form.get("selectedCases")), note: form.get("note") ?? "" });
    const file = form.get("file");
    assert(file instanceof File && /^[a-z0-9][a-z0-9_. -]{0,119}$/i.test(file.name) && /\.(xlsx|csv)$/i.test(file.name),
      400, "INVALID_FILE", "Unggah CSV atau XLSX dengan nama valid.");
    const xlsx = /\.xlsx$/i.test(file.name);
    assert(file.size <= (xlsx ? 3 * 1024 * 1024 : 512 * 1024), 413, "BODY_TOO_LARGE", "Ukuran sumber melebihi batas.");
    source = { kind: xlsx ? "uploaded_xlsx" : "uploaded_csv" };
    fileName = file.name;
    bytes = Buffer.from(await file.arrayBuffer());
  } else {
    const job = await body(request, jobSource);
    input = job;
    source = { kind: "job_version", jobId: job.jobId, deliverableId: job.deliverableId, versionId: job.versionId };
    const artifact = await readVerifiedArtifactVersionBytes(client, config, ownerId, job.jobId, job.deliverableId, job.versionId);
    assert(artifact.kind === "test_case", 400, "INVALID_REQUEST", "Pilih versi Test Case.");
    ({ fileName, bytes } = artifact);
  }
  assert(sanitizeRegistryOrigin(new URL(input.options.targetUrl).origin), 400, "INVALID_REQUEST", "Target harus berupa domain HTTPS publik.");
  const reference = await versionCsv({ fileName, bytes }, AUTOMATION_ARTIFACT_LIMIT);
  const preview = validateAndPreviewCsv(reference.csvText, reference.fileName, source.kind);
  assert(preview.valid, 422, "INVALID_CSV_STRUCTURE", preview.errors[0]?.message ?? "Sumber tidak valid.");
  const selections = new Map(input.selectedCases?.map(item => [item.caseKey, item.skip]));
  const cases = preview.cases.filter(c => !input.selectedCases || selections.has(c.caseKey)).map(c => ({
    caseKey: c.caseKey, title: c.title, expected: c.expected, skip: selections.get(c.caseKey) ?? false,
  }));
  assert(!input.selectedCases || cases.length === selections.size, 400, "INVALID_REQUEST", "Pilihan case tidak ada pada sumber.");
  const digest = sha(bytes);
  if (source.kind === "uploaded_xlsx") await storePrivateTestingWorkbook(client, sourceWorkbookPath(ownerId, digest), bytes, digest);
  const fingerprint = sha(JSON.stringify([source, fileName, digest, input.options, input.note, cases]));
  const result = await rpc(client, "qa_create_automation_run", { p_source: { ...source, fileName, sha256: digest, allCasesSelected: cases.length === preview.cases.length && cases.every(c => !c.skip),
    ...(source.kind === "uploaded_csv" ? { rawCsv: bytes.toString("utf8") } : {}) }, p_options: input.options,
    p_note: input.note, p_cases: cases, p_idempotency_key: key, p_fingerprint: fingerprint, p_runner_secret: secret });
  const run = result.run as StoredDispatch;
  if (run.delivery_status === "pending") await dispatchRun(client, config, run);
  return { status: result.replay ? 200 : 201, payload: { ...(await getTestingRun(client, run.run_id)), replay: Boolean(result.replay) } };
}

type StoredDispatch = {
  run_id: string; execution_attempt_id: string; environment: AutomationOptions["environment"]; environment_base_url: string;
  scope_urls: string[]; security_policy: AutomationOptions["securityPolicy"]; prohibitions: string; note: string;
  file_name: string; file_sha256: string; delivery_status: string; all_cases_selected: boolean;
};
async function dispatchRun(client: SupabaseClient, config: AppConfig, run: StoredDispatch) {
  const secret = credential(), webhook = readWebhookConfig();
  const tokens = automationTokens(webhook.callbackKeyMaterial, run.run_id, run.execution_attempt_id);
  const { data, error } = await client.from("qa_test_run_cases").select("case_key,skip_requested")
    .eq("run_id", run.run_id).order("case_index");
  if (error) throw databaseFault(error);
  const identity = { p_run_id: run.run_id, p_execution_attempt_id: run.execution_attempt_id, p_runner_secret: secret };
  const bound = await rpc(client, "qa_bind_automation_run_cap", { ...identity, p_secret_hash: sha(tokens.storage),
    p_expires_at: new Date(Date.now() + 3600000).toISOString() });
  if (!bound) return;
  const outcome = await sendAutomationDispatch(config.origin, webhook, { runId: run.run_id, executionId: run.execution_attempt_id,
    environment: run.environment, targetUrl: run.environment_base_url, scopeUrls: run.scope_urls, securityPolicy: run.security_policy,
    prohibitions: run.prohibitions, note: run.note, sourceFile: { fileName: run.file_name, sha256: run.file_sha256 },
    selectedCases: (data ?? []).filter(c => !c.skip_requested).map(c => ({ caseKey: c.case_key })),
    allCasesSelected: run.all_cases_selected });
  await rpc(client, "qa_record_automation_dispatch_outcome", { ...identity, p_delivery_status: outcome.outcome,
    p_last_error: outcome.outcome === "rejected" ? outcome.message : outcome.outcome === "unknown" ? "Penerimaan webhook belum terkonfirmasi." : null });
}
export async function retryAutomationRun(client: SupabaseClient, config: AppConfig, runId: string) {
  credential(); readWebhookConfig();
  const run = await rpc(client, "qa_prepare_automation_retry", { p_run_id: runId });
  await dispatchRun(client, config, run);
  const result = await getTestingRun(client, runId);
  return { ...result, deliveryStatus: result.run.deliveryStatus };
}

function machine(config: AppConfig, runId: string) {
  const key = readWebhookConfig().callbackKeyMaterial;
  const storage = automationTokens(key, runId, "").storage;
  const client = createPublicClient(config, { "x-qa-automation-capability": storage });
  return { key, client };
}
export async function applyAutomationCallback(request: Request, config: AppConfig) {
  const { rawBytes, json } = await rawJsonBody(request);
  const event = parse(automationCallback, json);
  const { key, client } = machine(config, event.runId);
  verifyAutomationCallback(request.headers, automationTokens(key, event.runId, event.executionId).callback, rawBytes);
  return rpc(client, "qa_apply_automation_callback", { p_run_id: event.runId, p_execution_attempt_id: event.executionId,
    p_status: event.status === "succeeded" ? "completed" : event.status, p_summary: event.summary, p_error: event.error,
    p_started_at: event.startedAt, p_finished_at: event.finishedAt, p_cases: event.cases });
}
type MachineContext = { executionId: string; sourceKind: string; fileName: string; sha256: string; path: string | null; rawCsv: string | null };
function attachment(bytes: Buffer, name: string, mime: string) {
  assert(/^[a-z0-9][a-z0-9_. -]{0,119}$/i.test(name), 409, "INVALID_FILE", "Nama file tersimpan tidak valid.");
  return new Response(new Uint8Array(bytes), { headers: { "cache-control":"private, no-store", "x-content-type-options":"nosniff",
    "content-type":mime, "content-disposition":'attachment; filename="' + name + '"', "referrer-policy":"no-referrer" } });
}
async function storedBytes(client: SupabaseClient, bucketId: string, path: string, digest: string) {
  const { data, error } = await client.storage.from(bucketId).download(path);
  assert(!error && data, 503, "ARTIFACT_STORAGE_UNAVAILABLE", "File tersimpan belum dapat dibaca.");
  assert(data.size <= AUTOMATION_ARTIFACT_LIMIT, 413, "BODY_TOO_LARGE", "File melebihi batas.");
  const bytes = Buffer.from(await data.arrayBuffer());
  assert(sha(bytes) === digest, 409, "ARTIFACT_CONFLICT", "Checksum file tersimpan berbeda.");
  return bytes;
}
export async function automationSource(request: Request, config: AppConfig, runId: string) {
  const { key, client } = machine(config, runId);
  const ctx: MachineContext = await rpc(client, "qa_automation_machine_context", { p_run_id: runId });
  verifyAutomationSource(request, automationTokens(key, runId, ctx.executionId).source, runId);
  const bytes = ctx.rawCsv !== null ? Buffer.from(ctx.rawCsv) : await storedBytes(client,
    ctx.sourceKind === "uploaded_xlsx" ? "qa-testing-workbooks" : "qa-deliverables", ctx.path!, ctx.sha256);
  assert(sha(bytes) === ctx.sha256, 409, "SOURCE_CHANGED", "Checksum sumber berubah.");
  return attachment(bytes, ctx.fileName, /\.xlsx$/i.test(ctx.fileName) ? "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" : "text/csv; charset=utf-8");
}
type Artifact = { artifact_id: string; kind: AutomationArtifactKind; file_name: string; object_name: string; sha256: string;
  size_bytes: number; ready_at: string | null; content_type: string; deliverable_version_id: string | null };
function artifactDto(a: Artifact) {
  return { artifactId:a.artifact_id, kind:a.kind, fileName:a.file_name, sizeBytes:a.size_bytes, sha256:a.sha256,
    readyAt:a.ready_at, deliverableVersionId:a.deliverable_version_id };
}
export async function acceptAutomationArtifact(request: Request, config: AppConfig, runId: string, kind: AutomationArtifactKind) {
  const { key, client } = machine(config, runId);
  const ctx: MachineContext = await rpc(client, "qa_automation_machine_context", { p_run_id: runId });
  requireAutomationToken(request.headers.get("authorization")?.match(/^Bearer ([0-9a-f]{64})$/i)?.[1] ?? null,
    automationTokens(key, runId, ctx.executionId).upload(kind));
  const form = await multipart(request, AUTOMATION_ARTIFACT_LIMIT, ["file","sha256"]);
  const file = form.get("file"), digest = form.get("sha256");
  assert(file instanceof File && typeof digest === "string", 400, "INVALID_MULTIPART", "Kirim file dan sha256.");
  const bytes = Buffer.from(await file.arrayBuffer());
  const mime = validateAutomationArtifact(kind, file.name, bytes, digest);
  const identity = { p_run_id: runId, p_execution_attempt_id: ctx.executionId, p_kind: kind, p_sha256: digest };
  const reserved: Artifact = await rpc(client, "qa_reserve_automation_artifact", { ...identity, p_file_name:file.name,
    p_size_bytes:bytes.length,p_content_type:mime });
  if (reserved.ready_at) return { status:200, payload:{ artifact:artifactDto(reserved), replay:true } };
  const { error } = await client.storage.from(bucket).upload(reserved.object_name, new Uint8Array(bytes), { contentType:mime, upsert:false });
  if (error) await storedBytes(client, bucket, reserved.object_name, digest);
  const finished = await rpc(client, "qa_finish_automation_artifact", identity);
  return { status:error ? 200 : 201, payload:{ artifact:artifactDto(finished), replay:Boolean(error) } };
}
async function ownerArtifact(client: SupabaseClient, runId: string, kind: AutomationArtifactKind) {
  const { data, error } = await client.from("qa_automation_run_artifacts").select("*").eq("run_id",runId)
    .eq("kind",kind).not("ready_at","is",null).maybeSingle<Artifact>();
  if (error) throw databaseFault(error);
  assert(data,404,"ARTIFACT_NOT_FOUND","Artefak belum tersedia.");
  return data;
}
export async function downloadAutomationArtifact(client: SupabaseClient, runId: string, kind: AutomationArtifactKind) {
  const a = await ownerArtifact(client, runId, kind);
  return attachment(await storedBytes(client,bucket,a.object_name,a.sha256),a.file_name,a.content_type);
}
export async function promoteAutomationWorkbook(client: SupabaseClient, config: AppConfig, runId: string) {
  const a = await ownerArtifact(client,runId,"updated_workbook");
  const { run } = await getTestingRun(client,runId);
  assert(run.sourceKind==="job_version" && run.jobId && run.deliverableId,409,"INVALID_REQUEST","Promosi memerlukan versi Test Case dari job.");
  if (a.deliverable_version_id) return { versionId:a.deliverable_version_id,replay:true };
  const note = "Automation run " + runId;
  const existing = await client.from("qa_artifact_versions").select("version_id").eq("deliverable_id",run.deliverableId)
    .eq("revision_note",note).eq("sha256",a.sha256).not("ready_at","is",null).limit(1).maybeSingle();
  if (existing.error) throw databaseFault(existing.error);
  let id: string | undefined = existing.data?.version_id;
  if (!id) {
    const bytes = await storedBytes(client,bucket,a.object_name,a.sha256);
    const { grant } = await issueArtifactRevisionGrant(client,config,run.jobId,run.deliverableId);
    const form = new FormData();
    form.set("file",new File([new Uint8Array(bytes)],a.file_name,{ type:a.content_type }));
    form.set("sha256",a.sha256); form.set("documentStatus","draft"); form.set("revisionNote",note);
    const result = await uploadArtifactRevision(new Request(grant.uploadUrl,{
      method:"POST",headers:{authorization:"Bearer "+grant.uploadToken},body:form }),config,run.jobId,grant.executionId,run.deliverableId,undefined,undefined,AUTOMATION_ARTIFACT_LIMIT);
    id = result.payload.version.versionId;
  }
  await rpc(client,"qa_link_automation_version",{p_run_id:runId,p_version_id:id});
  return {versionId:id,replay:Boolean(existing.data)};
}
