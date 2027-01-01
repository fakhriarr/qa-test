import { z } from "zod";

export const BUG_HUNT_FIXTURE = {
  environmentId: "bug-hunt-fixture",
  startUrl: "https://bug-hunt.example.test/",
  unavailableUrl: "https://bug-hunt.example.test/unavailable",
  templateLabel: "NONRESMI - fixture Bug Hunt",
  reportName: "Bug Report.xlsx",
} as const;
export const BUG_HUNT_ZERO_MESSAGE = "Tidak ada bug terverifikasi pada cakupan yang diperiksa.";
export const BUG_HUNT_FIXTURE_COLUMNS = ["bugId", "targetId", "title", "steps", "actual", "expected", "evidence"] as const;

const text = (max: number) => z.string().trim().min(1).max(max);
// Single source of truth for Bug Hunt focus values (order is the canonical UI/SQL order).
// SQL mirror: qa_bug_hunt_validate_scope in migration 022.
export const BUG_HUNT_FOCUS = ["functional", "visual", "content", "validation", "data_consistency", "passive_security"] as const;
export type BugHuntFocus = typeof BUG_HUNT_FOCUS[number];
// Best-effort accident guard, not a security control (instructions/prohibitions are free text sent to the analyst).
// Matches assignments such as "password: abc", "token=xyz", "Bearer <long token>"; plain prose like
// "Jangan ubah password pengguna" is allowed.
const CREDENTIAL_PATTERNS = [
  /\b(?:password|passwd|pwd|kata\s*sandi|token|secret|api[-_ ]?key|cookie)\s*[:=]\s*\S+/i,
  /\bBearer\s+[A-Za-z0-9._~+/-]{16,}/i,
  /\b(?:user(?:name)?|email)\s*[:=]\s*\S+\s+(?:pass(?:word)?)\s*[:=]/i,
];
export const BUG_HUNT_CREDENTIALS_MESSAGE =
  "Jangan menulis username, password, token, atau cookie di sini. Bug Analyst memakai login yang tersimpan di sisinya.";
export const containsCredentialPattern = (value: string) => CREDENTIAL_PATTERNS.some(pattern => pattern.test(value));
const noCredentials = (value: string) => !containsCredentialPattern(value);
const url = text(2048).pipe(z.url());
const revision = z.number().int().positive().max(Number.MAX_SAFE_INTEGER);
const uuid = z.uuid();
export const bugHuntIdempotencyKey = z.uuidv4();
export const bugHuntRevision = z.strictObject({ revision });
// One-time handoff envelope: browser-sealed for Jess, relayed opaquely. No plaintext field exists here.
const base64 = (max: number) => z.string().min(1).max(max).regex(/^[A-Za-z0-9+/]+={0,2}$/, "Gunakan base64 standar.");
const canonicalOrigin = z.url().refine(raw => {
  try {
    const u = new URL(raw);
    return u.origin === raw && u.protocol === "https:" && !u.port && !u.username && !u.password && !u.search && !u.hash;
  } catch { return false; }
}, "Gunakan origin HTTPS kanonik tanpa userinfo, query, fragmen, atau port.");
export const bugHuntCredential = z.strictObject({
  version: z.literal(1),
  envelopeId: z.uuid(),
  keyId: z.string().regex(/^[0-9a-f]{8,32}$/i, "keyId harus 8-32 hex."),
  alg: z.literal("RSA-OAEP-3072+A256GCM"),
  origin: canonicalOrigin,
  issuedAt: z.iso.datetime({ offset: true }),
  wrappedKey: base64(512),
  iv: base64(24),
  ciphertext: base64(4096),
}).refine(value => new TextEncoder().encode(JSON.stringify(value)).length <= 8192, "Envelope melebihi 8 KiB.");
export type BugHuntCredential = z.infer<typeof bugHuntCredential>;
export type BugHuntDispatchCredential = BugHuntCredential & { expiresAt: string; oneTime: true };
export const bugHuntStartRequest = bugHuntRevision.extend({ credential: bugHuntCredential.optional() });
export type BugHuntStartRequest = z.infer<typeof bugHuntStartRequest>;
export const bugHuntBrief = z.strictObject({
  environmentId: text(200),
  startUrl: url,
  prohibitions: z.array(text(2000).refine(noCredentials, BUG_HUNT_CREDENTIALS_MESSAGE)).max(25),
  instructions: z.string().trim().max(2000).refine(noCredentials, BUG_HUNT_CREDENTIALS_MESSAGE),
  focus: z.array(z.enum(BUG_HUNT_FOCUS)).max(BUG_HUNT_FOCUS.length)
    .refine(items => new Set(items).size === items.length, "Fokus harus unik."),
  // Policy v3: no per-run submit flag or origin registry. Strict, so a leftover `options` key is rejected.
});
export const bugHuntTarget = z.strictObject({
  id: uuid,
  kind: z.enum(["page", "anchor", "section", "popup_trigger"]),
  parentId: uuid.nullable(),
  label: text(200),
  url,
  locator: text(500).nullable(),
  source: z.enum(["scan", "manual"]),
  selected: z.boolean(),
});
export const createBugHuntDraft = z.strictObject({
  brief: bugHuntBrief,
  targets: z.array(bugHuntTarget).max(100).default([]),
});
export const replaceBugHuntDraft = createBugHuntDraft.extend({
  revision,
  targets: z.array(bugHuntTarget).max(100),
});
export const bugHuntFixtureResult = z.strictObject({
  scenario: z.enum(["one_bug", "zero_bugs"]),
  simulateUploadFailure: z.boolean().default(false),
});
export type BugHuntBrief = z.infer<typeof bugHuntBrief>;
export type BugHuntTarget = z.infer<typeof bugHuntTarget>;
export type BugHuntDraft = { draftId: string; revision: number; brief: BugHuntBrief; targets: BugHuntTarget[] };
export type BugHuntScan = {
  scanId: string; revision: number; targets: BugHuntTarget[]; warnings: string[]; partial: boolean;
};
export type BugHuntSnapshot = {
  snapshotId: string; createdAt: string; draftId: string; revision: number; brief: BugHuntBrief;
  targets: BugHuntTarget[];
  policyVersion: "fixture-v1" | "read-only-v1" | "open-readonly-v1" | "bug-hunt-policy-v2" | "bug-hunt-policy-v3";
  // Audit record written at start (policy v3 only); never the source of permission.
  authorization?: BugHuntAuthorization;
};
export type BugHuntStart<S extends string = "handoff_pending"> = {
  runId: string; status: S; snapshotId: string; snapshotHash: string; replay: boolean;
};
export type BugHuntBug = Record<typeof BUG_HUNT_FIXTURE_COLUMNS[number], string>;
export type BugHuntResult = {
  mode: "fixture"; resultVersion: 1;
  targets: Array<{ targetId: string; status: "checked" | "skipped" | "blocked"; reason: string | null }>;
  nextRunSuggestions: Array<{ label: string; url: string; reason: string }>;
  needsConfirmation: Array<{ targetId: string; question: string; evidence: string }>;
  verifiedBugs: BugHuntBug[];
  summaryMessage: string | null;
};
export type BugHuntArtifact = {
  fileName: typeof BUG_HUNT_FIXTURE.reportName; sha256: string; sizeBytes: number; status: "ready";
};
export type BugHuntRun<S extends string = "handoff_pending" | "report_pending" | "ready"> = {
  runId: string; status: S; snapshot: BugHuntSnapshot;
  snapshotHash: string; result: BugHuntResult | null; artifact: BugHuntArtifact | null;
  error: { code: string; message: string } | null;
};

// Production contracts. Legacy defaults on BugHuntRun/Start keep the dev fixture consumer compatible.
export const BUG_HUNT_ENVIRONMENTS = ["development", "staging", "production", "other"] as const;
export const BUG_HUNT_COLUMNS = ["Section", "Steps", "Issue", "Expected Result", "Suggest", "Attachment",
  "Priority", "Status Dev", "Developer", "Status Test", "Tester", "Note"] as const;
export const BUG_HUNT_PRIORITIES = ["Low", "Medium", "High", "Trivial"] as const;
export const BUG_HUNT_DEV_STATUSES = ["Open", "On Progress", "RTT", "Reopen", "Rebug", "Rejected"] as const;
export const BUG_HUNT_TEST_STATUSES = ["New", "Done", "Need Approval", "Pending"] as const;
export const BUG_HUNT_STATUSES = ["scope_locked", "dispatched", "running", "report_pending", "ready", "failed"] as const;
export const bugHuntStatus = z.enum(BUG_HUNT_STATUSES);
export type BugHuntStatus = z.infer<typeof bugHuntStatus>;
export const bugHuntDeliveryStatus = z.enum(["not_sent", "sending", "accepted", "failed", "unknown"]);
export const bugHuntPublicUrl = url.refine(raw => {
  try {
    const u = new URL(raw);
    return u.href === raw && u.protocol === "https:" && !u.port && !u.username && !u.password && !u.search &&
      !u.hash && !u.pathname.startsWith("//") && /^[a-z0-9-]+(?:\.[a-z0-9-]+)*\.[a-z][a-z0-9-]*$/i.test(u.hostname) &&
      !/\.(?:local|localhost|internal|test|invalid|example|onion|home|lan)$/i.test(u.hostname) &&
      !/[\\\s]/.test(raw);
  } catch { return false; }
}, "Gunakan URL HTTPS publik kanonik tanpa userinfo, query atau fragmen.");
export const bugHuntProductionBrief = bugHuntBrief.extend({
  environmentId: z.enum(BUG_HUNT_ENVIRONMENTS), startUrl: bugHuntPublicUrl,
});
export const bugHuntProductionResult = z.strictObject({
  targets: z.array(z.strictObject({ targetId: uuid, status: z.enum(["checked", "skipped", "blocked"]),
    reason: text(2000).nullable() })).min(1).max(100)
    .refine(items => new Set(items.map(item => item.targetId)).size === items.length),
  needsConfirmation: z.array(z.strictObject({ targetId: uuid, question: text(2000), evidence: text(4000) })).max(100),
  nextRunSuggestions: z.array(z.strictObject({ label: text(200), url: bugHuntPublicUrl, reason: text(2000) })).max(100),
  verifiedBugCount: z.number().int().min(0).max(500),
  verifiedBugs: z.array(z.strictObject({ bugId: text(200), targetId: uuid, title: text(2000), steps: text(8000),
    actual: text(8000), expected: text(8000), evidence: text(8000) })).max(100).default([]),
  summaryMessage: text(4000).nullable(),
}).refine(value => value.verifiedBugs.length <= value.verifiedBugCount);
const callbackBase = { schemaVersion: z.literal(2), eventId: uuid, runId: uuid, snapshotId: uuid };
export const bugHuntCallback = z.discriminatedUnion("status", [
  z.strictObject({ ...callbackBase, sequence: z.literal(1), status: z.literal("running") }),
  z.strictObject({ ...callbackBase, sequence: z.literal(2), status: z.literal("result_submitted"), result: bugHuntProductionResult }),
  z.strictObject({ ...callbackBase, sequence: z.literal(2), status: z.literal("failed"),
    error: z.strictObject({ code: text(100), message: text(2000) }) }),
]);
export type BugHuntCallback = z.infer<typeof bugHuntCallback>;
export type BugHuntProductionResult = z.infer<typeof bugHuntProductionResult>;
export type BugHuntProductionRun = Omit<BugHuntRun<BugHuntStatus>, "result"> & {
  result: BugHuntProductionResult | null;
  deliveryStatus: z.infer<typeof bugHuntDeliveryStatus>;
  version: number; updatedAt: string; createdAt: string;
};
export type BugHuntProductionStart = BugHuntStart<BugHuntStatus> & {
  deliveryStatus?: z.infer<typeof bugHuntDeliveryStatus>;
};
export const bugHuntListRunsQuery = z.strictObject({
  limit: z.coerce.number().int().min(1).max(50).default(20), before: z.iso.datetime({ offset: true }).optional(),
  beforeId: uuid.optional(), view: z.literal("summary").optional(),
}).refine(value => Boolean(value.before) === Boolean(value.beforeId));
export type BugHuntRunList = { runs: BugHuntProductionRun[]; nextCursor: { before: string; beforeId: string } | null };
export type BugHuntRunSummary = Pick<BugHuntProductionRun, "runId" | "status" | "createdAt" | "updatedAt"> &
  Pick<BugHuntSnapshot["brief"], "startUrl"> & {
    environmentId: (typeof BUG_HUNT_ENVIRONMENTS)[number];
    targetCount: number;
    policyVersion: BugHuntSnapshot["policyVersion"];
  };
export type BugHuntRunSummaryList = { runs: BugHuntRunSummary[]; nextCursor: BugHuntRunList["nextCursor"] };
export type BugHuntDispatchResponse = { runId: string; status: BugHuntStatus;
  deliveryStatus: z.infer<typeof bugHuntDeliveryStatus>; replay: boolean };
export const BUG_HUNT_ENDPOINTS = {
  drafts: "/api/v1/bug-hunts/drafts", runs: "/api/v1/bug-hunts/runs",
  scan: "/api/v1/bug-hunts/drafts/{draftId}/scans", start: "/api/v1/bug-hunts/drafts/{draftId}/runs",
  run: "/api/v1/bug-hunts/runs/{runId}", dispatch: "/api/v1/bug-hunts/runs/{runId}/dispatch",
  retry: "/api/v1/bug-hunts/runs/{runId}/retry", reconcile: "/api/v1/bug-hunts/runs/{runId}/reconcile",
  callback: "/api/v1/callbacks/bug-hunt", upload: "/api/v1/callbacks/bug-hunt/runs/{runId}/report",
  download: "/api/v1/bug-hunts/runs/{runId}/report.xlsx",
} as const;
export const BUG_HUNT_ERRORS = {
  SETUP_REQUIRED: 503, WEBHOOK_UNCONFIGURED: 503, DATABASE_UNAVAILABLE: 503, ROUTE_NOT_FOUND: 404,
  AUTH_REQUIRED: 401, MEMBERSHIP_REQUIRED: 403, NOT_FOUND: 404, SCOPE_DENIED: 422, INVALID_TARGETS: 422,
  EMPTY_SCOPE: 422, SCAN_UNAVAILABLE: 422, REVISION_CONFLICT: 409, IDEMPOTENCY_CONFLICT: 409,
  DISPATCH_IN_PROGRESS: 409, ACTION_NOT_ALLOWED: 409, UNAUTHORIZED_CALLBACK: 401,
  EVENT_CONFLICT: 409, TERMINAL_CONFLICT: 409, INVALID_REQUEST: 400, HOST_NOT_ALLOWED: 403, ORIGIN_NOT_ALLOWED: 403,
  MACHINE_REQUEST_REQUIRED: 403, METHOD_NOT_ALLOWED: 405, MULTIPART_REQUIRED: 415, INVALID_MULTIPART: 400, BODY_TOO_LARGE: 413, INVALID_CALLBACK: 400, ARTIFACT_CONFLICT: 409, ARTIFACT_NOT_READY: 409,
  ARTIFACT_STORAGE_UNAVAILABLE: 503, ARTIFACT_INTEGRITY_FAILED: 503, INVALID_WORKBOOK: 422, HASH_MISMATCH: 422,
  CREDENTIAL_HANDOFF_DISABLED: 409, CREDENTIAL_ORIGIN_MISMATCH: 422, CREDENTIAL_ENV_NOT_ALLOWED: 422,
  CREDENTIAL_KEY_MISMATCH: 422, CREDENTIAL_EXPIRED: 422,
} as const;
export const BUG_HUNT_REPORT_TEMPLATE = {
  columns: BUG_HUNT_COLUMNS, headerRow: 1, maxBytes: 3145728, maxBugs: 500,
  priorities: BUG_HUNT_PRIORITIES, developerStatuses: BUG_HUNT_DEV_STATUSES, testStatuses: BUG_HUNT_TEST_STATUSES,
  zeroBugRule: "Header 12 kolom pada baris 1, tanpa baris bug atau placeholder; XLSX tetap wajib diunggah.",
  zeroBugMessage: BUG_HUNT_ZERO_MESSAGE,
} as const;

// Policy v3: no origin registry or per-run opt-in. A run is "dummy_submit" for any non-production
// environment and "readonly" for production or a legacy snapshot; the claim cannot raise that.
export type BugHuntAuthorization = { mode: "dummy_submit" | "readonly"; origin: string | null };
export const bugHuntDispatchCommand = z.strictObject({ credential: bugHuntCredential.optional() });
export const bugHuntReportUploadFields = z.strictObject({ file: z.instanceof(File), sha256: z.string().regex(/^[a-f0-9]{64}$/) });
export type BugHuntCallbackResponse = { runId: string; status: BugHuntStatus; replay: boolean; applied: boolean };
export type BugHuntUploadResponse = { artifact: BugHuntArtifact; replay: boolean };

export const createBugHuntProductionDraft = createBugHuntDraft.extend({ brief: bugHuntProductionBrief });
export const replaceBugHuntProductionDraft = replaceBugHuntDraft.extend({ brief: bugHuntProductionBrief });

// Bookmarklet scan import (Option A): DOM inventory pushed from a real laptop browser for
// targets whose Cloudflare challenge blocks server-side fetch. Mirrors DeepScanResult.
export const scanImportSection = z.strictObject({
  label: text(200), locator: text(500), url,
});
export const scanImportPopup = z.strictObject({
  label: text(200), parentUrl: url,
  triggerLabel: text(200).nullable(), triggerSelector: text(500).nullable(), locator: text(500).nullable(),
});
export const scanImportFormField = z.strictObject({
  name: z.string().trim().max(120).nullable(),
  type: text(40),
  label: z.string().trim().max(160).nullable(),
  placeholder: z.string().trim().max(160).nullable(),
  required: z.boolean(),
  options: z.array(text(120)).max(50).optional(),
});
export const scanImportForm = z.strictObject({
  id: z.string().trim().max(120).nullable(),
  label: z.string().trim().max(160).nullable(),
  inDialog: z.string().trim().max(120).nullable(),
  fields: z.array(scanImportFormField).max(25),
  submitLabels: z.array(text(120)).max(5),
});
export const scanImportPageSummary = z.strictObject({
  title: z.string().trim().max(200),
  metaDescription: z.string().trim().max(400).nullable(),
  lang: z.string().trim().max(32).nullable(),
  headings: z.array(z.strictObject({ level: z.number().int().min(1).max(6), text: text(200) })).max(40),
  buttons: z.array(text(120)).max(40),
  forms: z.array(scanImportForm).max(10),
  textBlocks: z.array(text(400)).max(30),
});
export type ScanImportPageSummary = z.infer<typeof scanImportPageSummary>;
export const scanImportSchema = z.strictObject({
  startUrl: bugHuntPublicUrl,
  finalUrl: url,
  links: z.array(url).max(100),
  sections: z.array(scanImportSection).max(100),
  popups: z.array(scanImportPopup).max(100),
  warnings: z.array(text(500)).max(10),
  pageSummary: scanImportPageSummary.optional(),
});
export type ScanImport = z.infer<typeof scanImportSchema>;
export type ScanImportResponse = {
  imported: true; startUrl: string; links: number; sections: number; popups: number; importedAt: string;
};
