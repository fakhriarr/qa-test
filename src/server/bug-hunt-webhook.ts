import "./only";
import { createHmac, hkdfSync, timingSafeEqual } from "node:crypto";
import { BUG_HUNT_REPORT_TEMPLATE, bugHuntCallback, wantsDummySubmit, type BugHuntAuthorization,
  type BugHuntOriginCheckStatus, type BugHuntProductionRun } from "../contracts/bug-hunt";
import { parse } from "./boundary";
import type { WebhookConfig } from "./config";
import { assert } from "./errors";
import { signCallbackPayload, signOpenBotWebhook, type WebhookSendOutcome } from "./webhook";

export function bugHuntCallbackToken(key: Uint8Array, runId: string, snapshotId: string) {
  return Buffer.from(hkdfSync("sha256", key, runId, "qa-bug-hunt:callback-token:v1:" + snapshotId, 32)).toString("hex");
}
export function bugHuntReportToken(callbackToken: string, runId: string) {
  return createHmac("sha256", callbackToken).update("qa-bug-hunt-report:v1:" + runId).digest("hex");
}
// Server-only capability: the upload bearer token never grants direct Storage access.
export function bugHuntStorageCapability(key: Uint8Array, runId: string) {
  return createHmac("sha256", key).update("qa-bug-hunt-storage:v1:" + runId).digest("hex");
}
export function requireBugHuntToken(supplied: string | null, expected: string) {
  assert(supplied && /^[0-9a-f]{64}$/.test(supplied) && timingSafeEqual(Buffer.from(supplied), Buffer.from(expected)),
    401, "UNAUTHORIZED_CALLBACK", "Autentikasi callback tidak valid.");
}
export function verifyBugHuntCallback(config: WebhookConfig, request: Request, raw: Buffer, json: unknown, now = Date.now()) {
  const timestamp = request.headers.get("x-qa-timestamp"), signature = request.headers.get("x-qa-signature");
  assert(timestamp && /^(0|[1-9][0-9]{0,12})$/.test(timestamp) && Math.abs(Math.floor(now / 1000) - Number(timestamp)) <= 300,
    401, "UNAUTHORIZED_CALLBACK", "Callback kedaluwarsa atau timestamp tidak valid.");
  const event = parse(bugHuntCallback, json);
  const token = bugHuntCallbackToken(config.callbackKeyMaterial, event.runId, event.snapshotId);
  requireBugHuntToken(signature?.match(/^sha256=([0-9a-f]{64})$/)?.[1] ?? null,
    signCallbackPayload(token, timestamp, raw).slice(7));
  return { event, token };
}
export const BUG_HUNT_POLICY_VERSION = "bug-hunt-policy-v2";
const POLICY_FORBIDDEN = ["performance_testing", "security_exploitation", "destructive_mutations"];
const BASE_FORBIDDEN_ACTIONS = ["edit_existing_data", "delete_data", "payment", "send_email", "send_whatsapp", "send_notification",
  "upload_file", "fuzzing", "injection", "auth_bypass", "port_scan", "exploitation", "performance_testing", "store_or_reveal_credentials"];
// Pure and fail-closed: dummy submit is emitted only when the claim authorization (from qa_bug_hunt_claim_dispatch)
// AND the snapshot agree. Anything missing, stale or inconsistent degrades to read-only, never the reverse.
export function buildBugHuntPolicy(run: Pick<BugHuntProductionRun, "snapshot">, authorization?: BugHuntAuthorization | null,
  now = Date.now()) {
  const { brief, policyVersion } = run.snapshot, sameOrigin = new URL(brief.startUrl).origin;
  // An authorization for another origin is inconsistent with this snapshot: ignore it entirely.
  const claim = authorization?.origin === sameOrigin ? authorization : null;
  const dummy = claim?.mode === "staging_dummy_submit" && claim.originCheck.status === "verified_staging" &&
    policyVersion === BUG_HUNT_POLICY_VERSION &&
    wantsDummySubmit(brief) && brief.environmentId === "staging";
  const status: BugHuntOriginCheckStatus = dummy ? "verified_staging"
    : policyVersion !== BUG_HUNT_POLICY_VERSION ? "legacy_snapshot"
    : brief.environmentId === "production" ? "production"
    : claim?.originCheck.status === "verified_staging" ? "verified_staging" : "unverified";
  const originCheck = { status, source: "server_registry" as const,
    checkedAt: claim?.originCheck.checkedAt ?? new Date(now).toISOString() };
  const security = { passiveOnly: true, allowed: ["response_headers", "cookie_attributes", "visible_information"] };
  const common = { version: BUG_HUNT_POLICY_VERSION, sameOrigin, forbidden: POLICY_FORBIDDEN, originCheck };
  const tail = { security, instructionsCanOnlyRestrict: true, snapshotPolicyVersion: policyVersion };
  if (!dummy) return { ...common, mode: "readonly" as const,
    permissions: { submitDummyData: false, maxSavedRecords: 0, allowedOrigins: [] as string[], onCrossOriginRedirect: "stop" as const },
    forbiddenActions: [...BASE_FORBIDDEN_ACTIONS, "create_data", "submit_forms"], ...tail };
  return { ...common, mode: "staging_dummy_submit" as const,
    permissions: { submitDummyData: true, maxSavedRecords: 10, dummyDataPrefix: "[QA]", dummyEmailDomain: "example.com",
      allowedOrigins: [sameOrigin], onCrossOriginRedirect: "stop" as const, countOnlyPersistedRecords: true },
    reporting: { savedRecordCount: { field: "summaryMessage", format: "Data dummy tersimpan: N (prefix [QA])" } },
    forbiddenActions: BASE_FORBIDDEN_ACTIONS, ...tail };
}
export function buildBugHuntDispatch(origin: string, config: WebhookConfig, run: BugHuntProductionRun,
  authorization?: BugHuntAuthorization | null, now = Date.now()) {
  const callbackToken = bugHuntCallbackToken(config.callbackKeyMaterial, run.runId, run.snapshot.snapshotId);
  const timestamp = String(Math.floor(now / 1000)), deliveryId = "qa-bug-hunt:" + run.runId;
  const { brief, targets } = run.snapshot;
  const payload = { type: "qa.bug_hunt.dispatch", occurredAt: new Date(now).toISOString(), data: {
    schemaVersion: 2, runId: run.runId, snapshotId: run.snapshot.snapshotId, snapshotHash: run.snapshotHash,
    environment: brief.environmentId, startUrl: brief.startUrl, focus: brief.focus, prohibitions: brief.prohibitions,
    instructions: brief.instructions, targets,
    policy: buildBugHuntPolicy(run, authorization, now),
    reportTemplate: BUG_HUNT_REPORT_TEMPLATE,
    callback: { url: origin + "/api/v1/callbacks/bug-hunt", token: callbackToken },
    reportUpload: { url: `${origin}/api/v1/callbacks/bug-hunt/runs/${run.runId}/report`, method: "PUT",
      token: bugHuntReportToken(callbackToken, run.runId) },
  } };
  const bytes = Buffer.from(JSON.stringify(payload));
  return { bytes, payload, headers: { "content-type": "application/json", "x-openbot-timestamp": timestamp,
    "x-openbot-delivery-id": deliveryId, "x-openbot-signature": signOpenBotWebhook(config.webhookSecret, timestamp, deliveryId, bytes) } };
}
export async function sendBugHuntDispatch(origin: string, config: WebhookConfig, run: BugHuntProductionRun,
  authorization?: BugHuntAuthorization | null, fetchImpl: typeof fetch = fetch): Promise<WebhookSendOutcome> {
  const dispatch = buildBugHuntDispatch(origin, config, run, authorization);
  if (dispatch.bytes.length > 65536) return { outcome: "rejected", status: 413, code: "WEBHOOK_REJECTED", message: "Payload Bug Hunt melebihi 64 KiB." };
  try {
    const response = await fetchImpl(config.webhookUrl, { method: "POST", headers: dispatch.headers,
      body: new Uint8Array(dispatch.bytes), cache: "no-store", redirect: "error", signal: AbortSignal.timeout(15000) });
    await response.body?.cancel().catch(() => {});
    if (response.status === 200 || response.status === 202) return { outcome: "accepted", status: response.status };
    if ([400, 401, 404, 413].includes(response.status)) return { outcome: "rejected", status: response.status as 400 | 401 | 404 | 413,
      code: "WEBHOOK_REJECTED", message: `Webhook Bug Hunt menolak pengiriman (HTTP ${response.status}). Periksa konfigurasi sebelum retry.` };
  } catch { /* An uncertain send must reconcile using the same stable delivery ID. */ }
  return { outcome: "unknown" };
}
