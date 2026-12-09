import { z } from "zod";
import { uuidSchema } from "./index";
import { requestUrl } from "./requests";

const httpsUrl = requestUrl.refine(value => value.startsWith("https://"));
export const automationOptions = z.strictObject({
  environment: z.enum(["staging", "production"]),
  targetUrl: httpsUrl,
  scopeUrls: z.array(httpsUrl).min(1).max(64),
  prohibitions: z.string().max(2000).default(""),
  securityPolicy: z.strictObject({ mode: z.enum(["readonly", "functional"]), allowFormSubmit: z.boolean() }),
}).refine(value => value.environment !== "production" || (value.securityPolicy.mode === "readonly" && !value.securityPolicy.allowFormSubmit),
  "Production wajib baca-saja.").refine(value => {
    try { return value.scopeUrls.every(url => new URL(url).origin === new URL(value.targetUrl).origin); }
    catch { return false; }
  }, "Cakupan harus satu origin.");
export type AutomationOptions = z.infer<typeof automationOptions>;
export const automationCallback = z.strictObject({
  schemaVersion: z.literal(1), runId: uuidSchema, executionId: uuidSchema,
  status: z.enum(["running", "succeeded", "failed"]), summary: z.string().max(2000).default(""),
  error: z.string().max(1000).nullable().default(null),
  startedAt: z.iso.datetime({ offset: true }).nullable().default(null),
  finishedAt: z.iso.datetime({ offset: true }).nullable().default(null),
  cases: z.array(z.strictObject({
    caseKey: z.string().min(1).max(120), status: z.enum(["pass", "fail", "blocked", "skipped"]),
    actualResult: z.string().max(2000).default(""), expectedResult: z.string().max(1000).default(""),
    errorMessage: z.string().max(2000).default(""), evidenceUrl: httpsUrl.or(z.literal("")).default(""),
    durationMs: z.number().int().nonnegative().max(2147483647).nullable().default(null),
  })).max(200).default([]),
}).refine(value => new Set(value.cases.map(item => item.caseKey)).size === value.cases.length);
