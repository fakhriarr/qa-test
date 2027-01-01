import "./only";
import { createHmac, hkdfSync, timingSafeEqual } from "node:crypto";
import { BUG_HUNT_REPORT_TEMPLATE, bugHuntCallback, type BugHuntAuthorization, type BugHuntCredential,
  type BugHuntProductionRun } from "../contracts/bug-hunt";
import { BUG_HUNT_PROOF_MAX_BYTES, BUG_HUNT_PROOF_MIME_TYPES } from "../contracts/bug-hunt-proofs";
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
export const BUG_HUNT_POLICY_VERSION = "bug-hunt-policy-v3";
// Pure and fail-closed: dummy submit needs the current policy version, a non-production environment and a
// claim authorization for the same origin. Missing, stale or inconsistent input degrades to read-only,
// never the reverse. Only user-written prohibitions/instructions restrict the work; there are no built-in ones.
export function buildBugHuntPolicy(run: Pick<BugHuntProductionRun, "snapshot">, authorization?: BugHuntAuthorization | null) {
  const { brief, policyVersion } = run.snapshot;
  let sameOrigin: string | null = null;
  try { sameOrigin = new URL(brief.startUrl).origin; } catch { sameOrigin = null; }
  const claim = sameOrigin && authorization?.origin === sameOrigin ? authorization : null;
  const dummy = claim?.mode === "dummy_submit" && policyVersion === BUG_HUNT_POLICY_VERSION &&
    brief.environmentId !== "production";
  return { version: BUG_HUNT_POLICY_VERSION, mode: dummy ? "dummy_submit" as const : "readonly" as const,
    sameOrigin, snapshotPolicyVersion: policyVersion,
    permissions: { submitDummyData: dummy, allowedOrigins: sameOrigin ? [sameOrigin] : [],
      onCrossOriginRedirect: "stop" as const },
    forbiddenActions: [] as string[],
    security: { passiveOnly: true, allowed: ["response_headers", "cookie_attributes", "visible_information"] },
    instructionsCanOnlyRestrict: true };
}
export function buildBugHuntDispatch(origin: string, config: WebhookConfig, run: BugHuntProductionRun,
  authorization?: BugHuntAuthorization | null, now = Date.now(), credential?: BugHuntCredential | null) {
  const callbackToken = bugHuntCallbackToken(config.callbackKeyMaterial, run.runId, run.snapshot.snapshotId);
  const timestamp = String(Math.floor(now / 1000)), deliveryId = "qa-bug-hunt:" + run.runId;
  const { brief, targets } = run.snapshot;
  const payload = { type: "qa.bug_hunt.dispatch", occurredAt: new Date(now).toISOString(), data: {
    schemaVersion: 2, runId: run.runId, snapshotId: run.snapshot.snapshotId, snapshotHash: run.snapshotHash,
    environment: brief.environmentId, startUrl: brief.startUrl, focus: brief.focus, prohibitions: brief.prohibitions,
    instructions: brief.instructions, targets,
    policy: buildBugHuntPolicy(run, authorization),
    // Opaque one-time envelope: relayed as-is, never stored or logged. Absent unless the user opted in.
    ...(credential ? { credentials: { ...credential, expiresAt: new Date(now + 30 * 60_000).toISOString(), oneTime: true } } : {}),
    reportTemplate: BUG_HUNT_REPORT_TEMPLATE,
    callback: { url: origin + "/api/v1/callbacks/bug-hunt", token: callbackToken },
    reportUpload: { url: `${origin}/api/v1/callbacks/bug-hunt/runs/${run.runId}/report`, method: "PUT",
      token: bugHuntReportToken(callbackToken, run.runId) },
    proofUpload: { urlTemplate: `${origin}/api/v1/callbacks/bug-hunt/runs/${run.runId}/proofs/{bugId}`,
      method: "PUT", maxBytes: BUG_HUNT_PROOF_MAX_BYTES, mimeTypes: BUG_HUNT_PROOF_MIME_TYPES },
  } };
  const bytes = Buffer.from(JSON.stringify(payload));
  return { bytes, payload, headers: { "content-type": "application/json", "x-openbot-timestamp": timestamp,
    "x-openbot-delivery-id": deliveryId, "x-openbot-signature": signOpenBotWebhook(config.webhookSecret, timestamp, deliveryId, bytes) } };
}
export async function sendBugHuntDispatch(origin: string, config: WebhookConfig, run: BugHuntProductionRun,
  authorization?: BugHuntAuthorization | null, fetchImpl: typeof fetch = fetch,
  credential?: BugHuntCredential | null): Promise<WebhookSendOutcome> {
  const dispatch = buildBugHuntDispatch(origin, config, run, authorization, Date.now(), credential);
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
