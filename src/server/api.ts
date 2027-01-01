import "./only";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import { createJobSchema, loginSchema, passwordSchema, uuidSchema } from "../contracts";
import { scanCommand } from "../contracts/hunt-scan";
import { createPublicClient, createSession, type Session } from "./auth";
import { readConfig, readWebhookConfig } from "./config";
import { body, boundedBytes, parse, rawJsonBody, trustedHost, trustedRequest } from "./boundary";
import { overviewBootstrap, testingBootstrap } from "./bootstrap";
import { Fault, assert } from "./errors";
import { Store } from "./store";
import { Service } from "./service";
import { timeStage, withServerTiming } from "./server-timing";
import { WebhookDispatcher, deriveCallbackToken, verifyAuthenticatedCallback, type RevisionRequestContext } from "./webhook";

import { requestUrl, revisionGrantRequestSchema, revisionRequestSchema, type RevisionRequestDispatchResult } from "../contracts/requests";
import { createTestRunSchema } from "../contracts/test-runs";
import {
  artifactPath, artifactToken, bindArtifactUploads, buildSignedArtifactSourceUrl, deliverableProgress,
  downloadArtifact, downloadSignedArtifactSource, issueArtifactRevisionGrant, jobArtifacts,
  readActiveArtifactSource, readVerifiedArtifactVersionBytes, uploadArtifact, uploadArtifactRevision,
} from "./artifacts";
import { discoverLinks } from "./discovery";
import { requestScan } from "./request-scan";
import { readScanImportLinks, readScanImportSnapshot } from "./scan-import";
import { uploadPrivateRequirement } from "./requirements";
import { previewXlsx } from "./testing-xlsx";
import { downloadReviewedWorkbook, reviewTestingWorkbook } from "./testing-review";
import { generateWorkbookForJob, generateWorkbookSchema } from "./testing-generator";
import { downloadTestingRunXlsx, downloadUploadedTestingWorkbook, exportTestingRunXlsx } from "./testing-xlsx-export";
import { handleDrafts, REQUEST_SCOPE_MARKER, submittedRequest } from "./requests";
import {
  createJobTestRun, executeJobTestRun, getJobTestRun, listJobTestRuns, listVersionCsvCases,
} from "./test-runs";
import {
  checkTestingEnvironmentConnection, createAndRunTestingSession, createTestingEnvironment,
  deleteTestingEnvironment, downloadTestingRunSourceCsv, exportTestingRunCsv, getBugReportDraft,
  getTestingCatalog, getTestingRun, listBugReportDrafts, listTestingEnvironments, listTestingRuns,
  previewTestingCsv, selectTestingEnvironment, updateTestingEnvironment,
} from "./testing";

import { acceptAutomationArtifact, applyAutomationCallback, automationSource, createAutomationRun,
  downloadAutomationArtifact, promoteAutomationWorkbook, retryAutomationRun } from "./automation";

const empty = z.strictObject({});

export async function dispatchDeliverableRevisionRequest(params: {
  client: Parameters<typeof issueArtifactRevisionGrant>[0];
  config: ReturnType<typeof readConfig>;
  webhookConfig: ReturnType<typeof readWebhookConfig>;
  ownerId: string;
  jobId: string;
  deliverableId: string;
  instruction: string;
  store?: Pick<Store, "job">;
  dispatcher?: Pick<WebhookDispatcher, "sendRevisionRequest">;
  issueGrant?: typeof issueArtifactRevisionGrant;
  readSource?: typeof readActiveArtifactSource;
  readSubmittedRequest?: typeof submittedRequest;
  readScanSnapshot?: typeof readScanImportSnapshot;
  nowMs?: number;
  requestId?: string;
}): Promise<{ revisionRequest: RevisionRequestDispatchResult }> {
  const store = params.store ?? new Store(params.client);
  const dispatcher = params.dispatcher ?? new WebhookDispatcher(params.config.origin, params.webhookConfig);
  const issueGrant = params.issueGrant ?? issueArtifactRevisionGrant;
  const readSource = params.readSource ?? readActiveArtifactSource;
  const readSubmitted = params.readSubmittedRequest ?? submittedRequest;
  const readSnapshot = params.readScanSnapshot ?? readScanImportSnapshot;
  const nowMs = params.nowMs ?? Date.now();
  const revisionRequestId = params.requestId ?? randomUUID();

  const [job, source] = await Promise.all([
    store.job(params.jobId),
    readSource(params.client, params.ownerId, params.jobId, params.deliverableId),
  ]);
  const { grant } = await issueGrant(params.client, params.config, params.jobId, params.deliverableId, 1440);
  const downloadUrl = buildSignedArtifactSourceUrl({
    appOrigin: params.config.origin,
    keyMaterial: params.webhookConfig.callbackKeyMaterial,
    jobId: job.jobId,
    executionId: grant.executionId,
    deliverableId: params.deliverableId,
    objectPath: source.objectPath,
    fileName: source.fileName,
    versionNumber: grant.activeVersionNumber,
    nowMs,
  });

  let requestContext: RevisionRequestContext | undefined;
  if (job.scope === REQUEST_SCOPE_MARKER) {
    const details = await readSubmitted(params.client, params.jobId).catch(() => null);
    if (details) {
      const scanImportSnapshot = await readSnapshot(params.client, job.targetUrl).catch(() => undefined);
      requestContext = {
        environment: details.environment,
        scopeUrls: details.scopeUrls,
        suggestions: details.suggestions,
        prohibitions: details.prohibitions,
        ...(scanImportSnapshot ? { scanImportSnapshot } : {}),
      };
    }
  }

  const callbackToken = deriveCallbackToken(params.webhookConfig.callbackKeyMaterial, job.jobId, grant.executionId);
  const outcome = await dispatcher.sendRevisionRequest({
    requestId: revisionRequestId,
    job,
    deliverableId: params.deliverableId,
    kind: grant.kind,
    revisionInstruction: params.instruction,
    requestContext,
    sourceFile: {
      versionNumber: grant.activeVersionNumber,
      fileName: source.fileName,
      downloadUrl,
    },
    upload: {
      url: grant.uploadUrl,
      token: grant.uploadToken,
      expectedActiveVersion: grant.activeVersionNumber,
    },
    callbackToken,
  });

  if (outcome.outcome === "rejected") {
    throw new Fault(502, outcome.code, outcome.message);
  }
  if (outcome.outcome !== "accepted") {
    throw new Fault(503, "WEBHOOK_UNAVAILABLE", "Gagal mengirim permintaan revisi ke Agent QA. Coba lagi sebentar.");
  }

  return {
    revisionRequest: {
      requestId: revisionRequestId,
      jobId: job.jobId,
      deliverableId: params.deliverableId,
      baseVersionNumber: grant.activeVersionNumber,
      expectedNextVersion: grant.activeVersionNumber + 1,
      dispatchedAt: new Date(nowMs).toISOString(),
      expiresAt: grant.expiresAt,
    },
  };
}

export const handleRequest = withServerTiming(handleApi, path =>
  path === "/api/v1/auth/session" || path === "/api/v1/overview/bootstrap" ||
  path === "/api/v1/drafts" || path.startsWith("/api/v1/drafts/") || path.startsWith("/api/v1/testing/"));

async function handleApi(request: Request): Promise<Response> {
  const requestId = randomUUID(); let session: Session | undefined;
  const headers = { "Cache-Control": "private, no-store", "X-QA-Mode": "simulation", "X-QA-Storage": "supabase",
    "X-QA-Notice": "SIMULASI AGENT - bukan integrasi QA OpenBot; penyimpanan Supabase", "X-Request-Id": requestId };
  const reply = (value: unknown, status = 200) => Response.json(value, { status, headers });
  try {
    const config = readConfig();
    const url = new URL(request.url);
    if (url.pathname === "/api/v1/callbacks/automation") {
      trustedHost(request, config.origin);
      assert(request.method === "POST" && !url.search, 405, "METHOD_NOT_ALLOWED", "Gunakan POST tanpa query.");
      return reply(await applyAutomationCallback(request, config));
    }
    const automationMachine = url.pathname.match(/^\/api\/v1\/callbacks\/automation\/runs\/([^/]+)\/(source|artifacts\/(updated-workbook|playwright-bundle))$/);
    if (automationMachine) {
      trustedHost(request, config.origin);
      const runId = parse(uuidSchema, automationMachine[1]);
      if (automationMachine[2] === "source") {
        assert(request.method === "GET",405,"METHOD_NOT_ALLOWED","Gunakan GET.");
        return await automationSource(request,config,runId);
      }
      assert(["PUT","POST"].includes(request.method) && !url.search,405,"METHOD_NOT_ALLOWED","Gunakan PUT atau POST.");
      const result = await acceptAutomationArtifact(request,config,runId,automationMachine[3] === "updated-workbook" ? "updated_workbook" : "playwright_bundle");
      return reply(result.payload,result.status);
    }
    if (url.pathname === "/api/v1/callbacks/qa") {
      trustedHost(request, config.origin);
      assert(!url.search, 400, "INVALID_REQUEST", "Parameter query tidak didukung.");
      assert(request.method === "POST", 405, "METHOD_NOT_ALLOWED", "Method tidak diizinkan.");
      const webhookConfig = readWebhookConfig();
      const { rawBytes, json } = await rawJsonBody(request);
      const { event, callbackToken } = verifyAuthenticatedCallback({
        webhookConfig,
        timestampHeader: request.headers.get("x-qa-timestamp"),
        signatureHeader: request.headers.get("x-qa-signature"),
        rawBody: rawBytes,
        parsedJson: json,
      });
      const store = new Store(createPublicClient(config));
      return reply(await store.agentCallback(callbackToken, event), 200);
    }
    const revisionSourceMatch = url.pathname.match(/^\/api\/v1\/callbacks\/qa\/([^/]+)\/executions\/([^/]+)\/deliverables\/([^/]+)\/source$/);
    if (revisionSourceMatch) {
      trustedHost(request, config.origin);
      assert(request.method === "GET", 405, "METHOD_NOT_ALLOWED", "Method tidak diizinkan.");
      const [jobId, executionId, itemId] = parse(z.tuple([uuidSchema, uuidSchema, uuidSchema]), revisionSourceMatch.slice(1));
      return await downloadSignedArtifactSource(request, config, jobId, executionId, itemId);
    }
    const revisionUploadMatch = url.pathname.match(/^\/api\/v1\/callbacks\/qa\/([^/]+)\/executions\/([^/]+)\/deliverables\/([^/]+)\/revisions$/);
    if (revisionUploadMatch) {
      trustedHost(request, config.origin);
      assert(!url.search, 400, "INVALID_REQUEST", "Parameter query tidak didukung.");
      assert(request.method === "POST", 405, "METHOD_NOT_ALLOWED", "Method tidak diizinkan.");
      const [jobId, executionId, itemId] = parse(z.tuple([uuidSchema, uuidSchema, uuidSchema]), revisionUploadMatch.slice(1));
      const result = await uploadArtifactRevision(request, config, jobId, executionId, itemId);
      return reply(result.payload, result.status);
    }
    const artifactMatch = url.pathname.match(/^\/api\/v1\/callbacks\/qa\/([^/]+)\/executions\/([^/]+)\/deliverables\/([^/]+)$/);
    if (artifactMatch) {
      trustedHost(request, config.origin);
      assert(!url.search, 400, "INVALID_REQUEST", "Parameter query tidak didukung.");
      assert(request.method === "PUT", 405, "METHOD_NOT_ALLOWED", "Method tidak diizinkan.");
      const [jobId, executionId, itemId] = parse(z.tuple([uuidSchema, uuidSchema, uuidSchema]), artifactMatch.slice(1));
      return reply(await uploadArtifact(request, config, jobId, executionId, itemId));
    }
    if (url.pathname.startsWith("/api/v1/callbacks/")) {
      trustedHost(request, config.origin);
      throw new Fault(503, "CALLBACK_DISABLED", "Callback simulator dinonaktifkan. Gunakan endpoint callback QA resmi.");
    }
    trustedRequest(request, config.origin);
    assert(url.pathname === "/api/v1/auth/confirm" || !url.search, 400, "INVALID_REQUEST", "Parameter query tidak didukung.");
    session = createSession(request, config);
    const send = (value: unknown, status = 200) => session!.apply(reply(value, status));
    if (url.pathname === "/api/v1/auth/login" && request.method === "POST") {
      const input = await body(request, loginSchema);
      const { error } = await session.client.auth.signInWithPassword(input);
      if (error && (error.status ?? 500) >= 500) throw new Fault(503, "AUTH_UNAVAILABLE", "Layanan login belum dapat dijangkau.");
      assert(!error, 401, "INVALID_CREDENTIALS", "Login gagal. Periksa akun atau hubungi operator.");
      try {
        const user = await session.requireUser();
        return send({ user, mode: "simulation", storage: "supabase" });
      } catch (error) {
        await session.client.auth.signOut({ scope: "local" }); throw error;
      }
    }
    if (url.pathname === "/api/v1/auth/logout" && request.method === "POST") {
      await body(request, empty);
      const { error } = await session.client.auth.signOut({ scope: "local" });
      assert(!error, 503, "LOGOUT_UNAVAILABLE", "Logout belum dapat dikonfirmasi. Coba kembali.");
      return send({ signedOut: true });
    }
    if (url.pathname === "/api/v1/auth/confirm" && request.method === "GET") {
      const keys = [...url.searchParams.keys()];
      assert(keys.length === 2 && keys.includes("token_hash") && keys.includes("type") && url.searchParams.get("type") === "invite", 400, "INVALID_INVITE", "Tautan undangan tidak valid.");
      const token_hash = url.searchParams.get("token_hash") ?? "";
      assert(/^[A-Za-z0-9_-]{32,256}$/.test(token_hash), 400, "INVALID_INVITE", "Tautan undangan tidak valid.");
      const { error } = await session.client.auth.verifyOtp({ token_hash, type: "invite" });
      assert(!error, 400, "INVALID_INVITE", "Tautan undangan tidak valid atau kedaluwarsa.");
      await session.requireUser();
      return session.apply(new Response(null, { status: 303, headers: { ...headers, Location: config.origin + "/login?invited=1", "Referrer-Policy": "no-referrer" } }));
    }
    const user = await session.requireUser();
    if (url.pathname === "/api/v1/requirements") {
      assert(request.method === "POST", 405, "METHOD_NOT_ALLOWED", "Method tidak diizinkan.");
      return send(await uploadPrivateRequirement(request, session.client, user.id), 201);
    }
    if (url.pathname === "/api/v1/auth/session" && request.method === "GET") return send({ user, mode: "simulation", storage: "supabase" });
    if (url.pathname === "/api/v1/overview/bootstrap" || url.pathname === "/api/v1/testing/bootstrap") {
      assert(request.method === "GET", 405, "METHOD_NOT_ALLOWED", "Gunakan GET.");
      assert(!url.search, 400, "INVALID_REQUEST", "Parameter query tidak didukung.");
      const bootstrap = url.pathname.endsWith("/overview/bootstrap") ? overviewBootstrap : testingBootstrap;
      return send(await bootstrap(session.client, user));
    }
    if (url.pathname === "/api/v1/auth/password" && request.method === "POST") {
      const input = await body(request, passwordSchema);
      const { error } = await session.client.auth.updateUser(input);
      assert(!error, 400, "PASSWORD_UPDATE_FAILED", "Password belum diperbarui. Periksa kebijakan password atau hubungi operator.");
      return send({ updated: true });
    }
    const store = new Store(session.client);
    if (url.pathname === "/api/v1/testing/reviews" || url.pathname === "/api/v1/testing/reviews/export.xlsx") {
      assert(request.method === "POST", 405, "METHOD_NOT_ALLOWED", "Method tidak diizinkan.");
      const context = { client: session.client, config, ownerId: user.id };
      if (url.pathname.endsWith("/export.xlsx")) return session.apply(await downloadReviewedWorkbook(request, context));
      return send(await reviewTestingWorkbook(request, context));
    }
    if (url.pathname === "/api/v1/testing/workbooks/preview") {
      assert(request.method === "POST", 405, "METHOD_NOT_ALLOWED", "Method tidak diizinkan.");
      const contentType = request.headers.get("content-type") ?? "";
      if (/^application\/json(?:\s*;|\s*$)/i.test(contentType)) {
        const source = await body(request, z.strictObject({
          sourceKind: z.literal("job_version"), jobId: uuidSchema, deliverableId: uuidSchema, versionId: uuidSchema,
        }));
        const version = await readVerifiedArtifactVersionBytes(session.client, config, user.id, source.jobId, source.deliverableId, source.versionId);
        assert(version.kind === "test_case" && version.fileName.toLowerCase().endsWith(".xlsx"), 400, "INVALID_FILE", "Versi harus berupa workbook Test Case XLSX.");
        let result: Awaited<ReturnType<typeof previewXlsx>>;
        try { result = await previewXlsx(version.bytes); }
        catch { throw new Fault(400, "INVALID_WORKBOOK", "Workbook tidak valid atau tidak didukung."); }
        return send({ ...result, sourceKind: "job_version", jobId: source.jobId, deliverableId: source.deliverableId, versionId: source.versionId });
      }
      assert(/^multipart\/form-data\s*;/i.test(contentType), 415, "MULTIPART_REQUIRED", "Gunakan multipart/form-data.");
      const raw = await boundedBytes(request, 3 * 1024 * 1024 + 65536);
      const form = await timeStage("parse", () =>
        new Response(new Uint8Array(raw), { headers: { "Content-Type": contentType } }).formData())
        .catch(() => { throw new Fault(400, "INVALID_MULTIPART", "Form multipart tidak valid."); });
      const file = form.get("file");
      assert([...form.keys()].length === 1 && file instanceof File && file.name.toLowerCase().endsWith(".xlsx"), 400, "INVALID_FILE", "Kirim satu file XLSX pada field file.");
      let result: Awaited<ReturnType<typeof previewXlsx>>;
      try { result = await previewXlsx(Buffer.from(await file.arrayBuffer())); }
      catch { throw new Fault(400, "INVALID_WORKBOOK", "Workbook tidak valid atau tidak didukung."); }
      return send(result);
    }
    if (url.pathname === "/api/v1/discovery") {
      assert(request.method === "POST", 405, "METHOD_NOT_ALLOWED", "Method tidak diizinkan.");
      const { targetUrl } = await body(request, z.strictObject({ targetUrl: requestUrl }));
      // Bookmarklet import wins for Cloudflare-challenged targets (same table as the Bug Hunt scan).
      const imported = await readScanImportLinks(session.client, targetUrl).catch(() => null);
      if (imported) return send({ candidates: imported, source: "scan-import" });
      return send({ candidates: await discoverLinks(targetUrl) });
    }
    if (url.pathname === "/api/v1/testing/catalog") {
      assert(request.method === "GET", 405, "METHOD_NOT_ALLOWED", "Method tidak diizinkan.");
      return send(await getTestingCatalog(session.client));
    }
    if (url.pathname === "/api/v1/testing/environments") {
      if (request.method === "GET") return send(await listTestingEnvironments(session.client));
      if (request.method === "POST") {
        const key = parse(uuidSchema, request.headers.get("idempotency-key"));
        const result = await createTestingEnvironment(request, session.client, key);
        return send(result.payload, result.status);
      }
      throw new Fault(405, "METHOD_NOT_ALLOWED", "Method tidak diizinkan.");
    }
    if (url.pathname === "/api/v1/testing/environments/select") {
      assert(request.method === "POST", 405, "METHOD_NOT_ALLOWED", "Method tidak diizinkan.");
      return send(await selectTestingEnvironment(request, session.client), 200);
    }
    const envItemMatch = url.pathname.match(/^\/api\/v1\/testing\/environments\/([^/]+)$/);
    if (envItemMatch) {
      const envId = parse(uuidSchema, decodeURIComponent(envItemMatch[1]));
      if (request.method === "PATCH") {
        return send(await updateTestingEnvironment(request, session.client, envId), 200);
      }
      if (request.method === "DELETE") {
        const rawContentType = request.headers.get("content-type") ?? "";
        if (rawContentType.trim().length > 0) {
          await body(request, empty);
        } else {
          const rawBytes = await request.arrayBuffer();
          assert(rawBytes.byteLength === 0, 415, "UNSUPPORTED_MEDIA_TYPE", "Gunakan Content-Type application/json.");
        }
        return send(await deleteTestingEnvironment(session.client, envId), 200);
      }
      throw new Fault(405, "METHOD_NOT_ALLOWED", "Method tidak diizinkan.");
    }
    const envCheckMatch = url.pathname.match(/^\/api\/v1\/testing\/environments\/([^/]+)\/check$/);
    if (envCheckMatch) {
      assert(request.method === "POST", 405, "METHOD_NOT_ALLOWED", "Method tidak diizinkan.");
      const rawContentType = request.headers.get("content-type") ?? "";
      if (rawContentType.trim().length > 0) {
        await body(request, empty);
      } else {
        const rawBytes = await request.arrayBuffer();
        assert(rawBytes.byteLength === 0, 415, "UNSUPPORTED_MEDIA_TYPE", "Gunakan Content-Type application/json.");
      }
      return send(await checkTestingEnvironmentConnection(session.client, decodeURIComponent(envCheckMatch[1])), 200);
    }
    if (url.pathname === "/api/v1/testing/preview") {
      assert(request.method === "POST", 405, "METHOD_NOT_ALLOWED", "Method tidak diizinkan.");
      return send(await previewTestingCsv(request, session.client, config, user.id));
    }
    if (url.pathname === "/api/v1/generator/workbooks") {
      assert(request.method === "POST", 405, "METHOD_NOT_ALLOWED", "Method tidak diizinkan.");
      const key = parse(uuidSchema, request.headers.get("idempotency-key"));
      const input = await body(request, generateWorkbookSchema);
      const result = await generateWorkbookForJob(session.client, config, user.id, key, input);
      return send(result.payload, result.status);
    }
    const testingXlsxSourceMatch = url.pathname.match(/^\/api\/v1\/testing\/runs\/([^/]+)\/source\.xlsx$/);
    if (testingXlsxSourceMatch) {
      assert(request.method === "GET", 405, "METHOD_NOT_ALLOWED", "Method tidak diizinkan.");
      return session.apply(await downloadUploadedTestingWorkbook(session.client, user.id, parse(uuidSchema, testingXlsxSourceMatch[1])));
    }
    const testingXlsxMatch = url.pathname.match(/^\/api\/v1\/testing\/runs\/([^/]+)\/export\.xlsx$/);
    if (testingXlsxMatch) {
      const runId = parse(uuidSchema, testingXlsxMatch[1]);
      if (request.method === "POST") {
        assert(!url.search && !request.headers.get("content-length")?.replace(/^0$/, ""), 400, "INVALID_REQUEST", "Permintaan ekspor tidak boleh berisi data.");
        const result = await exportTestingRunXlsx(session.client, config, user.id, runId);
        return send(result.payload, result.status);
      }
      assert(request.method === "GET", 405, "METHOD_NOT_ALLOWED", "Method tidak diizinkan.");
      return session.apply(await downloadTestingRunXlsx(session.client, config, user.id, runId));
    }
    const testingExportMatch = url.pathname.match(/^\/api\/v1\/testing\/runs\/([^/]+)\/(export|source)\.csv$/);
    if (testingExportMatch) {
      assert(request.method === "GET", 405, "METHOD_NOT_ALLOWED", "Method tidak diizinkan.");
      const runId = parse(uuidSchema, testingExportMatch[1]);
      const fileResponse = testingExportMatch[2] === "export"
        ? await exportTestingRunCsv(session.client, config, user.id, runId)
        : await downloadTestingRunSourceCsv(session.client, config, user.id, runId);
      return session.apply(fileResponse);
    }
    if (url.pathname === "/api/v1/testing/automation/runs" ||
        (url.pathname === "/api/v1/testing/runs" && request.headers.get("x-qa-run-mode") === "openbot_playwright")) {
      assert(request.method === "POST",405,"METHOD_NOT_ALLOWED","Gunakan POST.");
      const key = parse(uuidSchema,request.headers.get("idempotency-key"));
      const result = await createAutomationRun(request,session.client,config,user.id,key);
      return send(result.payload,result.status);
    }
    const automationOwner = url.pathname.match(/^\/api\/v1\/testing\/runs\/([^/]+)\/(retry|artifacts\/(updated-workbook|playwright-bundle)(\/promote)?)$/);
    if (automationOwner) {
      const runId = parse(uuidSchema,automationOwner[1]);
      if (automationOwner[2] === "retry") {
        assert(request.method === "POST",405,"METHOD_NOT_ALLOWED","Gunakan POST.");
        return send(await retryAutomationRun(session.client,config,runId));
      }
      if (automationOwner[4]) {
        assert(request.method === "POST" && automationOwner[3] === "updated-workbook",405,"METHOD_NOT_ALLOWED","Gunakan POST pada workbook.");
        return send(await promoteAutomationWorkbook(session.client,config,runId));
      }
      assert(request.method === "GET",405,"METHOD_NOT_ALLOWED","Gunakan GET.");
      return session.apply(await downloadAutomationArtifact(session.client,runId,automationOwner[3] === "updated-workbook" ? "updated_workbook" : "playwright_bundle"));
    }
    const testingRunMatch = url.pathname.match(/^\/api\/v1\/testing\/runs(?:\/([^/]+))?$/);
    if (testingRunMatch) {
      if (testingRunMatch[1]) {
        assert(request.method === "GET", 405, "METHOD_NOT_ALLOWED", "Method tidak diizinkan.");
        const runId = parse(uuidSchema, testingRunMatch[1]);
        return send(await getTestingRun(session.client, runId));
      }
      if (request.method === "GET") return send(await listTestingRuns(session.client));
      if (request.method === "POST") {
        const key = parse(uuidSchema, request.headers.get("idempotency-key"));
        const result = await createAndRunTestingSession(request, session.client, config, user.id, key);
        return send(result.payload, result.status);
      }
      throw new Fault(405, "METHOD_NOT_ALLOWED", "Method tidak diizinkan.");
    }
    const bugDraftMatch = url.pathname.match(/^\/api\/v1\/testing\/bug-drafts(?:\/([^/]+))?$/);
    if (bugDraftMatch) {
      assert(request.method === "GET", 405, "METHOD_NOT_ALLOWED", "Method tidak diizinkan.");
      if (bugDraftMatch[1]) {
        const draftId = parse(uuidSchema, bugDraftMatch[1]);
        return send(await getBugReportDraft(session.client, draftId));
      }
      return send(await listBugReportDrafts(session.client));
    }
    const draftScanMatch = url.pathname.match(/^\/api\/v1\/drafts\/([^/]+)\/scans$/);
    if (draftScanMatch) {
      assert(request.method === "POST", 405, "METHOD_NOT_ALLOWED", "Method tidak diizinkan.");
      const draftId = parse(uuidSchema, draftScanMatch[1]);
      const input = await body(request, scanCommand);
      return send(await requestScan(session.client, user.id, draftId, input));
    }
    const draftMatch = url.pathname.match(/^\/api\/v1\/drafts(?:\/([^/]+)(?:\/(submit))?)?$/);
    if (draftMatch) {
      const draftId = draftMatch[1] ? parse(uuidSchema, draftMatch[1]) : undefined;
      const result = await handleDrafts(request, session.client, draftId, Boolean(draftMatch[2]));
      return send(result.payload, result.status);
    }
    const revisionRequestMatch = url.pathname.match(/^\/api\/v1\/jobs\/([^/]+)\/deliverables\/([^/]+)\/revision-requests$/);
    if (revisionRequestMatch) {
      assert(request.method === "POST", 405, "METHOD_NOT_ALLOWED", "Method tidak diizinkan.");
      const [jobId, itemId] = parse(z.tuple([uuidSchema, uuidSchema]), revisionRequestMatch.slice(1));
      const input = await body(request, revisionRequestSchema);
      const webhookConfig = readWebhookConfig();
      const result = await dispatchDeliverableRevisionRequest({
        client: session.client,
        config,
        webhookConfig,
        ownerId: user.id,
        jobId,
        deliverableId: itemId,
        instruction: input.instruction,
      });
      return send(result, 202);
    }
    const revisionGrantMatch = url.pathname.match(/^\/api\/v1\/jobs\/([^/]+)\/deliverables\/([^/]+)\/revision-grants$/);
    if (revisionGrantMatch) {
      assert(request.method === "POST", 405, "METHOD_NOT_ALLOWED", "Method tidak diizinkan.");
      const [jobId, itemId] = parse(z.tuple([uuidSchema, uuidSchema]), revisionGrantMatch.slice(1));
      const input = await body(request, revisionGrantRequestSchema);
      return send(await issueArtifactRevisionGrant(session.client, config, jobId, itemId, input.ttlMinutes), 201);
    }
    const versionCasesMatch = url.pathname.match(/^\/api\/v1\/jobs\/([^/]+)\/deliverables\/([^/]+)\/versions\/([^/]+)\/cases$/);
    if (versionCasesMatch) {
      assert(request.method === "GET", 405, "METHOD_NOT_ALLOWED", "Method tidak diizinkan.");
      const [jobId, itemId, versionId] = parse(z.tuple([uuidSchema, uuidSchema, uuidSchema]), versionCasesMatch.slice(1));
      return send(await listVersionCsvCases(session.client, config, user.id, jobId, itemId, versionId));
    }
    const testRunExecuteMatch = url.pathname.match(/^\/api\/v1\/jobs\/([^/]+)\/test-runs\/([^/]+)\/execute$/);
    if (testRunExecuteMatch) {
      assert(request.method === "POST", 405, "METHOD_NOT_ALLOWED", "Method tidak diizinkan.");
      const [jobId, runId] = parse(z.tuple([uuidSchema, uuidSchema]), testRunExecuteMatch.slice(1));
      await body(request, empty);
      return send(await executeJobTestRun(session.client, jobId, runId), 200);
    }
    const testRunMatch = url.pathname.match(/^\/api\/v1\/jobs\/([^/]+)\/test-runs(?:\/([^/]+))?$/);
    if (testRunMatch) {
      const jobId = parse(uuidSchema, testRunMatch[1]);
      if (testRunMatch[2]) {
        assert(request.method === "GET", 405, "METHOD_NOT_ALLOWED", "Method tidak diizinkan.");
        const runId = parse(uuidSchema, testRunMatch[2]);
        return send(await getJobTestRun(session.client, jobId, runId));
      }
      if (request.method === "GET") return send(await listJobTestRuns(session.client, jobId));
      if (request.method === "POST") {
        const key = parse(uuidSchema, request.headers.get("idempotency-key"));
        const input = await body(request, createTestRunSchema);
        const result = await createJobTestRun(session.client, config, user.id, jobId, key, input);
        return send(result, result.replay ? 200 : 201);
      }
      throw new Fault(405, "METHOD_NOT_ALLOWED", "Method tidak diizinkan.");
    }
    const versionDownloadMatch = url.pathname.match(/^\/api\/v1\/jobs\/([^/]+)\/deliverables\/([^/]+)\/versions\/([^/]+)$/);
    if (versionDownloadMatch) {
      assert(request.method === "GET", 405, "METHOD_NOT_ALLOWED", "Method tidak diizinkan.");
      const [jobId, itemId, versionId] = parse(z.tuple([uuidSchema, uuidSchema, uuidSchema]), versionDownloadMatch.slice(1));
      return session.apply(await downloadArtifact(session.client, config, user.id, jobId, itemId, versionId));
    }
    const resultsMatch = url.pathname.match(/^\/api\/v1\/jobs\/([^/]+)\/deliverables(?:\/([^/]+))?$/);
    if (resultsMatch) {
      assert(request.method === "GET", 405, "METHOD_NOT_ALLOWED", "Method tidak diizinkan.");
      const jobId = parse(uuidSchema, resultsMatch[1]);
      if (resultsMatch[2]) {
        const itemId = parse(uuidSchema, resultsMatch[2]);
        return session.apply(await downloadArtifact(session.client, config, user.id, jobId, itemId));
      }
      const job = await store.job(jobId);
      const details = job.scope === REQUEST_SCOPE_MARKER ? await submittedRequest(session.client, jobId) : null;
      return send({ request: details, ...(await deliverableProgress(session.client, job)) });
    }
    if (url.pathname === "/api/v1/jobs") {
      if (request.method === "GET") return send({ mode: "simulation", jobs: await store.list() });
      if (request.method === "POST") {
        const key = parse(uuidSchema, request.headers.get("idempotency-key"));
        const { job, replay } = await store.create(await body(request, createJobSchema), key);
        return send({ job }, replay ? 200 : 201);
      }
      throw new Fault(405, "METHOD_NOT_ALLOWED", "Method tidak diizinkan.");
    }
    const match = url.pathname.match(/^\/api\/v1\/jobs\/([^/]+)(?:\/(dispatch|retry|reconcile))?$/);
    if (match) {
      const id = parse(uuidSchema, match[1]);
      if (!match[2] && request.method === "GET") return send({ job: await store.job(id) });
      if (match[2] && request.method === "POST") {
        await body(request, empty);
        // Validate webhook configuration BEFORE claiming DB lease so job stays not_sent if unconfigured.
        const webhookConfig = readWebhookConfig();
        const service = new Service(store, new WebhookDispatcher(config.origin, webhookConfig));
        const job = await service.dispatch(id, match[2] as "dispatch" | "retry" | "reconcile", async (current, token) => {
          if (current.scope !== REQUEST_SCOPE_MARKER) return;
          const details = await submittedRequest(store.client, id);
          assert(details, 503, "REQUESTS_UNCONFIGURED", "Data permintaan belum tersedia.");
          const items = await jobArtifacts(store.client, current);
          assert(items.length === details.deliverables.length, 503, "REQUESTS_UNCONFIGURED", "Daftar deliverable belum tersedia.");
          await bindArtifactUploads(store.client, current, items, webhookConfig.callbackKeyMaterial);
          const scanImportSnapshot = await readScanImportSnapshot(store.client, current.targetUrl).catch(() => undefined);
          return {
            accessRequiresLogin: details.accessRequiresLogin, accessNotes: details.accessNotes,
            environment: details.environment, scopeUrls: details.scopeUrls,
            suggestions: details.suggestions, prohibitions: details.prohibitions,
            securityPolicy: "defensive_only",
            ...(scanImportSnapshot ? { scanImportSnapshot } : {}),
            deliverables: items.map(item => ({
              deliverableId: item.deliverable_id, kind: item.kind,
              uploadUrl: config.origin + artifactPath(current.jobId, current.executionId, item.deliverable_id),
              uploadToken: artifactToken(token, item.deliverable_id),
            })),
          };
        });
        return send({ job }, 202);
      }
      throw new Fault(405, "METHOD_NOT_ALLOWED", "Method tidak diizinkan.");
    }
    throw new Fault(404, "ROUTE_NOT_FOUND", "Endpoint tidak ditemukan.");
  } catch (error) {
    const fault = error instanceof Fault ? error : new Fault(503, "SERVICE_UNAVAILABLE", "Layanan belum dapat dijangkau. Muat ulang sebelum mencoba lagi.");
    const response = reply({ error: { code: fault.code, message: fault.message, requestId } }, fault.status);
    response.headers.set("Referrer-Policy", "no-referrer");
    return session ? session.apply(response) : response;
  }
}
