import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import type { SupabaseClient } from "@supabase/supabase-js";
import type { Job } from "../src/contracts";
import { revisionRequestSchema } from "../src/contracts/requests";
import { buildSignedArtifactSourceUrl, downloadSignedArtifactSource } from "../src/server/artifacts";
import { dispatchDeliverableRevisionRequest } from "../src/server/api";
import { REQUEST_SCOPE_MARKER } from "../src/server/requests";
import { buildOpenBotRevisionRequest, signOpenBotWebhook, WebhookDispatcher } from "../src/server/webhook";

const appOrigin = "https://qa.example.invalid";
const webhookConfig = {
  webhookUrl: "https://webhook.example.invalid/v1/webhooks/00000000-0000-4000-8000-000000000000",
  webhookSecret: "dummy-openbot-webhook-secret-example-only",
  callbackKeyMaterial: Buffer.from("0123456789abcdef0123456789abcdef", "utf8"),
};
const appConfig = {
  origin: appOrigin,
  supabaseUrl: "https://supabase.example.invalid",
  publishableKey: "sb_publishable_test",
};

function makeJob(overrides: Partial<Job> = {}): Job {
  return {
    schemaVersion: 1,
    jobId: "11111111-1111-4111-8111-111111111111",
    executionId: "22222222-2222-4222-8222-222222222222",
    mode: "simulation",
    targetUrl: "https://target.example.com/",
    scope: REQUEST_SCOPE_MARKER,
    acceptanceCriteria: ["Form kontak valid"],
    deliverables: ["summary", "checks", "findings"],
    createdAt: "2026-12-09T03:00:00.000Z",
    updatedAt: "2026-12-09T03:00:00.000Z",
    version: 1,
    deliveryStatus: "accepted",
    executionStatus: "succeeded",
    lastError: null,
    result: null,
    leaseExpiresAt: null,
    ...overrides,
  };
}

test("revisionRequestSchema validates min/max length, trimming, and strict keys", () => {
  assert.equal(revisionRequestSchema.safeParse({ instruction: "abc" }).success, false);
  assert.equal(revisionRequestSchema.safeParse({ instruction: "   abcd   " }).success, false);
  assert.equal(revisionRequestSchema.safeParse({ instruction: "a".repeat(2001) }).success, false);
  assert.equal(revisionRequestSchema.safeParse({ instruction: "Tambahkan negative case", extra: 1 }).success, false);

  const ok = revisionRequestSchema.safeParse({ instruction: "  Tambahkan negative case untuk email kosong.  " });
  assert.equal(ok.success, true);
  if (ok.success) assert.equal(ok.data.instruction, "Tambahkan negative case untuk email kosong.");
});

test("buildOpenBotRevisionRequest builds contract payload, deliveryId, and valid HMAC signature", () => {
  const job = makeJob();
  const requestId = "33333333-3333-4333-8333-333333333333";
  const deliverableId = "44444444-4444-4444-8444-444444444444";
  const nowMs = 1_796_790_000_000;
  const req = buildOpenBotRevisionRequest({
    appOrigin,
    webhookConfig,
    requestId,
    job,
    deliverableId,
    kind: "test_case",
    revisionInstruction: "Tambahkan skenario validasi nomor telepon.",
    requestContext: {
      environment: "staging",
      scopeUrls: ["https://target.example.com/"],
      suggestions: "Fokus form kontak",
      prohibitions: "Jangan submit form",
    },
    sourceFile: {
      versionNumber: 1,
      fileName: "test-case-v1.xlsx",
      downloadUrl: `${appOrigin}/api/v1/callbacks/qa/${job.jobId}/executions/${job.executionId}/deliverables/${deliverableId}/source?sig=abc`,
    },
    upload: {
      url: `${appOrigin}/api/v1/callbacks/qa/${job.jobId}/executions/${job.executionId}/deliverables/${deliverableId}/revisions`,
      token: "a".repeat(64),
      expectedActiveVersion: 1,
    },
    callbackToken: "b".repeat(64),
    nowMs,
  });

  assert.equal(req.payload.type, "qa.deliverable.revision_request");
  assert.equal(req.payload.data.schemaVersion, 1);
  assert.equal(req.payload.data.requestId, requestId);
  assert.equal(req.payload.data.jobId, job.jobId);
  assert.equal(req.payload.data.executionId, job.executionId);
  assert.equal(req.payload.data.deliverableId, deliverableId);
  assert.equal(req.payload.data.kind, "test_case");
  assert.equal(req.payload.data.targetUrl, job.targetUrl);
  assert.equal(req.payload.data.revisionInstruction, "Tambahkan skenario validasi nomor telepon.");
  assert.equal(req.payload.data.request?.environment, "staging");
  assert.equal(req.payload.data.sourceFile.versionNumber, 1);
  assert.equal(req.payload.data.upload.expectedActiveVersion, 1);
  assert.equal(req.payload.data.callback.url, `${appOrigin}/api/v1/callbacks/qa`);

  assert.equal(req.headers["x-openbot-delivery-id"], `qa-rev:${requestId}`);
  const expectedSig = signOpenBotWebhook(
    webhookConfig.webhookSecret,
    req.headers["x-openbot-timestamp"],
    req.headers["x-openbot-delivery-id"],
    req.bodyBytes,
  );
  assert.equal(req.headers["x-openbot-signature"], expectedSig);
});

test("buildSignedArtifactSourceUrl & downloadSignedArtifactSource verify HMAC, expiry, and path traversal", async () => {
  const ownerId = "55555555-5555-4555-8555-555555555555";
  const jobId = "11111111-1111-4111-8111-111111111111";
  const executionId = "22222222-2222-4222-8222-222222222222";
  const deliverableId = "44444444-4444-4444-8444-444444444444";
  const objectPath = `${ownerId}/${jobId}/${executionId}/${deliverableId}/v/66666666-6666-4666-8666-666666666666`;
  const nowMs = 1_796_790_000_000;
  const signedUrl = buildSignedArtifactSourceUrl({
    appOrigin,
    keyMaterial: webhookConfig.callbackKeyMaterial,
    jobId,
    executionId,
    deliverableId,
    objectPath,
    fileName: "test-case-v2.xlsx",
    versionNumber: 2,
    nowMs,
  });

  let downloadedPath = "";
  const downloader = async (_cfg: typeof appConfig, _id: unknown, path: string) => {
    downloadedPath = path;
    return new Blob([Buffer.from("PK\x03\x04dummy-xlsx-bytes")]);
  };

  // Valid signature & not expired -> 200 with attachment headers.
  const okRes = await downloadSignedArtifactSource(
    new Request(signedUrl),
    appConfig,
    jobId,
    executionId,
    deliverableId,
    { keyMaterial: webhookConfig.callbackKeyMaterial, nowMs: nowMs + 60_000, downloader },
  );
  assert.equal(okRes.status, 200);
  assert.equal(downloadedPath, objectPath);
  assert.equal(okRes.headers.get("content-type"), "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet");
  assert.equal(okRes.headers.get("content-disposition"), 'attachment; filename="test-case-v2.xlsx"');
  assert.equal(okRes.headers.get("cache-control"), "no-store");
  assert.equal(Buffer.from(await okRes.arrayBuffer()).toString("utf8"), "PK\x03\x04dummy-xlsx-bytes");

  // Tampered signature -> 401.
  const tamperedSig = new URL(signedUrl);
  tamperedSig.searchParams.set("sig", "0".repeat(64));
  await assert.rejects(
    downloadSignedArtifactSource(new Request(tamperedSig.toString()), appConfig, jobId, executionId, deliverableId, {
      keyMaterial: webhookConfig.callbackKeyMaterial, nowMs, downloader,
    }),
    { status: 401, code: "UNAUTHORIZED_CALLBACK" },
  );

  // Expired URL (past 6h TTL) -> 401.
  await assert.rejects(
    downloadSignedArtifactSource(new Request(signedUrl), appConfig, jobId, executionId, deliverableId, {
      keyMaterial: webhookConfig.callbackKeyMaterial, nowMs: nowMs + 21_601_000, downloader,
    }),
    { status: 401, code: "UNAUTHORIZED_CALLBACK" },
  );

  // Path traversal attempt even with valid signature -> 401.
  const traversalUrl = buildSignedArtifactSourceUrl({
    appOrigin,
    keyMaterial: webhookConfig.callbackKeyMaterial,
    jobId,
    executionId,
    deliverableId,
    objectPath: `../${jobId}/${executionId}/${deliverableId}`,
    fileName: "test-case-v2.xlsx",
    versionNumber: 2,
    nowMs,
  });
  await assert.rejects(
    downloadSignedArtifactSource(new Request(traversalUrl), appConfig, jobId, executionId, deliverableId, {
      keyMaterial: webhookConfig.callbackKeyMaterial, nowMs, downloader,
    }),
    { status: 401, code: "UNAUTHORIZED_CALLBACK" },
  );
});

test("dispatchDeliverableRevisionRequest sends webhook and never leaks tokens or signed URLs in response", async () => {
  const job = makeJob();
  const ownerId = "55555555-5555-4555-8555-555555555555";
  const deliverableId = "44444444-4444-4444-8444-444444444444";
  const secretUploadToken = "f".repeat(64);
  const uploadUrl = `${appOrigin}/api/v1/callbacks/qa/${job.jobId}/executions/${job.executionId}/deliverables/${deliverableId}/revisions`;
  const expiresAt = "2026-12-10T03:00:00.000Z";
  let capturedBody: string | null = null;

  const dispatcher = new WebhookDispatcher(
    appOrigin,
    webhookConfig,
    async (_input, init) => {
      capturedBody = String(init?.body ?? "");
      return new Response(null, { status: 202 });
    },
    () => 1_796_790_000_000,
  );

  const result = await dispatchDeliverableRevisionRequest({
    client: {} as SupabaseClient,
    config: appConfig,
    webhookConfig,
    ownerId,
    jobId: job.jobId,
    deliverableId,
    instruction: "Tambahkan test case dropdown layanan.",
    store: { job: async () => job },
    dispatcher,
    readSource: async () => ({
      executionId: job.executionId,
      kind: "test_case",
      objectPath: `${ownerId}/${job.jobId}/${job.executionId}/${deliverableId}`,
      fileName: "test-case-v1.xlsx",
      versionNumber: 1,
    }),
    issueGrant: async () => ({
      grant: {
        grantId: randomUUID(),
        deliverableId,
        jobId: job.jobId,
        executionId: job.executionId,
        kind: "test_case",
        uploadUrl,
        uploadToken: secretUploadToken,
        expiresAt,
        activeVersionNumber: 1,
        documentStatusDefault: "draft",
      },
    }),
    readSubmittedRequest: async () => ({
      accessRequiresLogin: false,
      accessNotes: "",
      targetUrl: job.targetUrl,
      environment: "production",
      scopeUrls: [job.targetUrl],
      acceptanceCriteria: job.acceptanceCriteria,
      suggestions: "",
      prohibitions: "Jangan submit form",
      deliverables: ["test_case"],
    }),
    readScanSnapshot: async () => undefined,
    nowMs: 1_796_790_000_000,
    requestId: "77777777-7777-4777-8777-777777777777",
  });

  // Verify webhook payload received token & signed source URL.
  assert.ok(capturedBody);
  const sent = JSON.parse(capturedBody);
  assert.equal(sent.type, "qa.deliverable.revision_request");
  assert.equal(sent.data.upload.token, secretUploadToken);
  assert.equal(sent.data.upload.url, uploadUrl);
  assert.ok(sent.data.sourceFile.downloadUrl.includes("/source?"));

  // Verify browser response metadata & zero leakage of secrets/URLs.
  assert.deepEqual(result, {
    revisionRequest: {
      requestId: "77777777-7777-4777-8777-777777777777",
      jobId: job.jobId,
      deliverableId,
      baseVersionNumber: 1,
      expectedNextVersion: 2,
      dispatchedAt: new Date(1_796_790_000_000).toISOString(),
      expiresAt,
    },
  });
  const serialized = JSON.stringify(result);
  assert.ok(!serialized.includes(secretUploadToken));
  assert.ok(!serialized.includes(uploadUrl));
  assert.ok(!serialized.includes("downloadUrl"));
  assert.ok(!serialized.includes("uploadToken"));
  assert.ok(!serialized.includes("sig="));
});
