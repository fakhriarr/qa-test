import "./only";
import { createHmac, hkdfSync, timingSafeEqual } from "node:crypto";
import type { AutomationArtifactKind } from "./automation-artifacts";
import { assert } from "./errors";
import { CALLBACK_MAX_SKEW_SECONDS, signCallbackPayload } from "./webhook";

const sourceTtlSeconds = 3600;
const mac = (key: string | Uint8Array, value: string) => createHmac("sha256", key).update(value).digest("hex");

export function automationTokens(key: Uint8Array, runId: string, executionId: string) {
  const callback = Buffer.from(hkdfSync("sha256", key, runId, "qa-automation:callback-token:v1:" + executionId, 32)).toString("hex");
  return {
    callback,
    source: mac(callback, "qa-automation-source:v1:" + runId),
    upload: (kind: AutomationArtifactKind) => mac(callback, "qa-automation-artifact:v1:" + runId + ":" + kind),
    storage: mac(key, "qa-automation-storage:v1:" + runId),
  };
}

export function requireAutomationToken(received: string | null, expected: string) {
  assert(received?.length === 64 && /^[0-9a-f]{64}$/.test(received) && timingSafeEqual(Buffer.from(received), Buffer.from(expected)),
    401, "UNAUTHORIZED_CALLBACK", "Autentikasi automation tidak valid.");
}

export function automationSourceUrl(origin: string, sourceToken: string, runId: string, now = Date.now()) {
  const url = new URL("/api/v1/callbacks/automation/runs/" + runId + "/source", origin);
  const exp = String(Math.floor(now / 1000) + sourceTtlSeconds);
  url.searchParams.set("exp", exp);
  url.searchParams.set("sig", mac(sourceToken, runId + "." + exp));
  return url.href;
}

export function verifyAutomationSource(request: Request, sourceToken: string, runId: string, now = Date.now()) {
  const authorization = request.headers.get("authorization");
  if (authorization) return requireAutomationToken(authorization.match(/^Bearer ([0-9a-f]{64})$/i)?.[1] ?? null, sourceToken);
  const params = new URL(request.url).searchParams;
  const exp = params.get("exp");
  const seconds = Math.floor(now / 1000);
  assert(params.size === 2 && exp && /^[1-9][0-9]{0,12}$/.test(exp) && Number(exp) > seconds && Number(exp) <= seconds + sourceTtlSeconds,
    401, "UNAUTHORIZED_CALLBACK", "URL sumber kedaluwarsa atau tidak valid.");
  requireAutomationToken(params.get("sig"), mac(sourceToken, runId + "." + exp));
}

export function verifyAutomationCallback(headers: Headers, token: string, raw: Buffer, now = Date.now()) {
  const timestamp = headers.get("x-qa-timestamp");
  assert(timestamp && /^(?:0|[1-9][0-9]{0,12})$/.test(timestamp) && Math.abs(Math.floor(now / 1000) - Number(timestamp)) <= CALLBACK_MAX_SKEW_SECONDS,
    401, "UNAUTHORIZED_CALLBACK", "Timestamp callback kedaluwarsa atau tidak valid.");
  const signature = headers.get("x-qa-signature")?.match(/^sha256=([0-9a-f]{64})$/)?.[1];
  requireAutomationToken(signature ?? null, signCallbackPayload(token, timestamp, raw).slice(7));
}

import { automationOptions, type AutomationOptions } from "../contracts/automation";
import type { WebhookConfig } from "./config";
import { parse } from "./boundary";
import { signOpenBotWebhook, WEBHOOK_MAX_BODY_BYTES, deliverWebhook } from "./webhook";

type AutomationDispatch = AutomationOptions & {
  runId: string; executionId: string; note: string;
  sourceFile: { fileName: string; sha256: string };
  selectedCases: { caseKey: string }[];
  allCasesSelected: boolean;
};

export function buildAutomationDispatch(origin: string, config: WebhookConfig, input: AutomationDispatch, now = Date.now()) {
  const { runId, executionId, note, sourceFile, selectedCases, allCasesSelected, ...rawOptions } = input;
  const options = parse(automationOptions, rawOptions);
  const tokens = automationTokens(config.callbackKeyMaterial, runId, executionId);
  const base = origin + "/api/v1/callbacks/automation";
  const artifacts = base + "/runs/" + runId + "/artifacts/";
  const data = {
    schemaVersion: 1, runId, executionId, ...options, note,
    sourceFile: { ...sourceFile, downloadUrl: automationSourceUrl(origin, tokens.source, runId, now) },
    selectedCases: selectedCases as typeof selectedCases | null,
    callback: { url: base, token: tokens.callback },
    uploads: {
      updatedWorkbook: { method: "PUT", url: artifacts + "updated-workbook", token: tokens.upload("updated_workbook") },
      playwrightBundle: { method: "PUT", url: artifacts + "playwright-bundle", token: tokens.upload("playwright_bundle") },
    },
  };
  const payload = { type: "qa.automation.dispatch", occurredAt: new Date(now).toISOString(), data };
  let rawBody = JSON.stringify(payload);
  if (Buffer.byteLength(rawBody) > WEBHOOK_MAX_BODY_BYTES && allCasesSelected) {
    data.selectedCases = null;
    rawBody = JSON.stringify(payload);
  }
  const timestamp = String(Math.floor(now / 1000));
  const deliveryId = "qa-automation:" + runId + ":" + executionId;
  const bodyBytes = Buffer.from(rawBody);
  return { url: config.webhookUrl, rawBody, bodyBytes, headers: {
    "Content-Type": "application/json", "x-openbot-timestamp": timestamp, "x-openbot-delivery-id": deliveryId,
    "x-openbot-signature": signOpenBotWebhook(config.webhookSecret, timestamp, deliveryId, bodyBytes),
  } };
}

export function sendAutomationDispatch(origin: string, config: WebhookConfig, input: AutomationDispatch, fetchImpl: typeof fetch = fetch) {
  return deliverWebhook(buildAutomationDispatch(origin, config, input), fetchImpl);
}
