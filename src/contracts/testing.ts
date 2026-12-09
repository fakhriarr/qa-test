import { z } from "zod";
import { uuidSchema } from "./index";
import {
  testRunCaseSelectionSchema,
  type ApprovedScenario,
  type CsvReferenceCase,
  type TestRun,
  type TestRunCase,
  type TestRunEnvironment,
  type TestRunMode,
} from "./test-runs";

export const TESTING_CSV_MAX_BYTES = 512 * 1024;
export const TESTING_MAX_CASES_PER_RUN = 200;
export const TESTING_MAX_ENVIRONMENTS_PER_OWNER = 20;
export const SYNTHETIC_ENVIRONMENT_ID = "synthetic_fixture";
export const STRUCTURED_SCENARIO_ID = "fixture_structured_steps";

export const STAGING_ENTRY_LOAD_SCENARIO_ID = "staging_entry_page_load";
export const STAGING_NAVIGATION_TITLE_SCENARIO_ID = "staging_page_navigation_title";
export const STAGING_VISIBLE_TEXT_SCENARIO_ID = "staging_page_visible_text";

export const STAGING_SCENARIO_IDS = [
  STAGING_ENTRY_LOAD_SCENARIO_ID,
  STAGING_NAVIGATION_TITLE_SCENARIO_ID,
  STAGING_VISIBLE_TEXT_SCENARIO_ID,
] as const;
export type StagingScenarioId = (typeof STAGING_SCENARIO_IDS)[number];

export const fixturePageIdSchema = z.enum(["home", "pricing", "docs", "download", "cart", "contact"]);
export type FixturePageId = z.infer<typeof fixturePageIdSchema>;

export const stagingRouteKeySchema = z.enum([
  "home",
  "pricing",
  "docs",
  "download",
  "cart",
  "contact",
  "about",
  "catalog",
]);
export type StagingRouteKey = z.infer<typeof stagingRouteKeySchema>;

export const fixtureControlIdSchema = z.enum([
  "cta_start",
  "nav_pricing",
  "nav_docs",
  "nav_download",
  "nav_cart",
  "nav_contact",
  "btn_select_free",
  "btn_select_pro",
  "btn_download_installer",
  "form_contact_submit",
]);
export type FixtureControlId = z.infer<typeof fixtureControlIdSchema>;

export const structuredFixtureActionSchema = z.discriminatedUnion("action", [
  z.strictObject({
    action: z.literal("navigate_fixture_page"),
    pageId: fixturePageIdSchema,
  }),
  z.strictObject({
    action: z.literal("click_fixture_control"),
    controlId: fixtureControlIdSchema,
  }),
  z.strictObject({
    action: z.literal("assert_page_title"),
    expectedText: z.string().trim().min(1).max(200),
  }),
  z.strictObject({
    action: z.literal("assert_text_visible"),
    expectedText: z.string().trim().min(1).max(200),
  }),
]);
export type StructuredFixtureAction = z.infer<typeof structuredFixtureActionSchema>;

export const structuredFixturePlanSchema = z.strictObject({
  pageId: fixturePageIdSchema,
  steps: z.array(structuredFixtureActionSchema).min(2).max(8),
});
export type StructuredFixturePlan = z.infer<typeof structuredFixturePlanSchema>;

export const stagingReadonlyPlanSchema = z.strictObject({
  kind: z.literal("staging_readonly"),
  routeKey: stagingRouteKeySchema,
  assertion: z.enum(["entry_load", "page_title", "text_visible"]),
  expectedText: z.string().trim().max(200),
});
export type StagingReadonlyPlan = z.infer<typeof stagingReadonlyPlanSchema>;

export type CaseTranslationStatus = "mapped_legacy" | "translated" | "blocked";

export type TestingPreviewCase = CsvReferenceCase & {
  steps: string;
  translationStatus: CaseTranslationStatus;
  actionSummary: string;
  blockReason: string;
  actionPlan: StructuredFixturePlan | null;
  stagingPlan?: StagingReadonlyPlan | null;
};

export const testingSourceKindSchema = z.enum(["uploaded_csv", "job_version", "uploaded_xlsx"]);
export type TestingSourceKind = z.infer<typeof testingSourceKindSchema>;

export const testingEnvironmentIdSchema = z.union([
  z.literal(SYNTHETIC_ENVIRONMENT_ID),
  uuidSchema,
]);
export type TestingEnvironmentId = string;

export const environmentConnectionStatusSchema = z.enum([
  "ready",
  "unchecked",
  "unregistered_target",
  "connection_blocked",
]);
export type EnvironmentConnectionStatus = z.infer<typeof environmentConnectionStatusSchema>;

export function normalizePublicHttpsBaseUrl(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 2048 || /[\u0000-\u001f\u007f\s\\]/u.test(trimmed)) return null;
  if (!/^https:\/\/[^/@?#\s\\]+/iu.test(trimmed)) return null;
  const afterScheme = trimmed.slice("https://".length);
  const slashIdx = afterScheme.indexOf("/");
  if (slashIdx !== -1) {
    const rawPath = afterScheme.slice(slashIdx);
    if (rawPath.includes("//") || /(?:^|\/)\.\.?(?:\/|$)/u.test(rawPath)) return null;
  }
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== "https:" || parsed.port !== "" || parsed.username || parsed.password) return null;
    if (parsed.search || parsed.hash) return null;
    if (!/^[a-z0-9-]+(?:\.[a-z0-9-]+)+$/iu.test(parsed.hostname)) return null;
    if (/^\d+(?:\.\d+){3}$/u.test(parsed.hostname)) return null;
    if (/\.(?:local|localhost|internal|test|invalid|example|onion|home|lan)$/iu.test(parsed.hostname)) return null;
    if (parsed.pathname.includes("//") || /(?:^|\/)\.\.?(?:\/|$)/u.test(parsed.pathname)) return null;
    const cleanPath = parsed.pathname === "/" ? "" : parsed.pathname.replace(/\/+$/u, "");
    return `${parsed.origin}${cleanPath}`;
  } catch {
    return null;
  }
}

export const STAGING_ENTRY_PATH_MAX = 200;
export const STAGING_ENTRY_MARKER_MAX = 200;

export function normalizeStagingEntryPath(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > STAGING_ENTRY_PATH_MAX) return null;
  if (!trimmed.startsWith("/") || trimmed.startsWith("//")) return null;
  if (/[?#\\\u0000-\u001f\u007f\s]/u.test(trimmed)) return null;
  if (/(?:^|\/)\.\.?(?:\/|$)/u.test(trimmed)) return null;
  return trimmed === "/" ? "/" : trimmed.replace(/\/+$/u, "");
}

export const stagingEntryPathSchema = z.string()
  .trim()
  .min(1, "Path halaman awal wajib diawali '/'.")
  .max(STAGING_ENTRY_PATH_MAX, "Path halaman awal maksimal 200 karakter.")
  .refine(value => normalizeStagingEntryPath(value) !== null, {
    message: "Path halaman awal harus same-origin, diawali '/', tanpa '..', query, fragmen, atau backslash.",
  })
  .transform(value => normalizeStagingEntryPath(value)!);

export const stagingEntryMarkerSchema = z.string()
  .trim()
  .max(STAGING_ENTRY_MARKER_MAX, "Teks harapan maksimal 200 karakter.")
  .refine(value => !/[\u0000-\u001f\u007f]/u.test(value), {
    message: "Teks harapan tidak boleh memuat karakter kontrol.",
  });

export const stagingRouteMapSchema = z.strictObject({
  home: stagingEntryPathSchema.optional(),
  pricing: stagingEntryPathSchema.optional(),
  docs: stagingEntryPathSchema.optional(),
  download: stagingEntryPathSchema.optional(),
  cart: stagingEntryPathSchema.optional(),
  contact: stagingEntryPathSchema.optional(),
  about: stagingEntryPathSchema.optional(),
  catalog: stagingEntryPathSchema.optional(),
});
export type StagingRouteMap = z.infer<typeof stagingRouteMapSchema>;

export const environmentHttpsBaseUrlSchema = z.string()
  .trim()
  .min(8)
  .max(2048)
  .refine(value => normalizePublicHttpsBaseUrl(value) !== null, {
    message: "Gunakan URL dasar HTTPS publik pada port standar tanpa query, fragmen, atau kredensial.",
  })
  .transform(value => normalizePublicHttpsBaseUrl(value)!);

export const createTestingEnvironmentSchema = z.strictObject({
  name: z.string().trim().min(1, "Nama environment wajib diisi.").max(80, "Nama environment maksimal 80 karakter."),
  baseUrl: environmentHttpsBaseUrlSchema,
  entryPath: stagingEntryPathSchema.optional().default("/"),
  entryMarker: stagingEntryMarkerSchema.optional().default(""),
  routes: stagingRouteMapSchema.optional(),
  setDefault: z.boolean().optional().default(true),
});
export type CreateTestingEnvironmentInput = z.infer<typeof createTestingEnvironmentSchema>;

export const updateTestingEnvironmentSchema = z.strictObject({
  name: z.string().trim().min(1, "Nama environment wajib diisi.").max(80, "Nama environment maksimal 80 karakter.").optional(),
  baseUrl: environmentHttpsBaseUrlSchema.optional(),
  entryPath: stagingEntryPathSchema.optional(),
  entryMarker: stagingEntryMarkerSchema.optional(),
  routes: stagingRouteMapSchema.optional(),
}).refine(value => Object.keys(value).length > 0, {
  message: "Isi minimal satu field yang ingin diubah.",
});
export type UpdateTestingEnvironmentInput = z.infer<typeof updateTestingEnvironmentSchema>;

export const selectTestingEnvironmentSchema = z.strictObject({
  environmentId: testingEnvironmentIdSchema,
});
export type SelectTestingEnvironmentInput = z.infer<typeof selectTestingEnvironmentSchema>;

export type RegisteredTestEnvironment = {
  environmentId: TestingEnvironmentId;
  kind: TestRunEnvironment;
  name: string;
  label: string;
  description: string;
  baseUrl: string;
  originUrl: string;
  entryPath: string;
  entryMarker: string;
  routes: Partial<Record<StagingRouteKey, string>>;
  mode: TestRunMode;
  isBuiltIn: boolean;
  isRealTarget: boolean;
  isDefault: boolean;
  ready: boolean;
  registryMatched: boolean;
  checkedEntryPath: string | null;
  connectionStatus: EnvironmentConnectionStatus;
  connectionMessage: string;
  lastCheckedTitle: string;
  lastCheckedAt: string | null;
  createdAt: string | null;
  updatedAt: string | null;
};

export type TestingEnvironmentConnectionCheck = {
  environmentId: TestingEnvironmentId;
  reachable: boolean;
  registryMatched: boolean;
  status: EnvironmentConnectionStatus;
  checkedPath: string | null;
  httpStatus: number | null;
  pageTitle: string | null;
  markerExpected: string | null;
  markerMatched: boolean;
  latencyMs: number;
  checkedAt: string;
  message: string;
};

export type CheckTestingEnvironmentResponse = {
  environment: RegisteredTestEnvironment;
  check: TestingEnvironmentConnectionCheck;
};

export type UpdateTestingEnvironmentResponse = {
  environment: RegisteredTestEnvironment;
  selectedEnvironmentId: TestingEnvironmentId;
  environments: RegisteredTestEnvironment[];
};

export type DeleteTestingEnvironmentResponse = {
  deletedEnvironmentId: TestingEnvironmentId;
  selectedEnvironmentId: TestingEnvironmentId;
  environments: RegisteredTestEnvironment[];
};

export type CsvValidationError = {
  row: number;
  column: number;
  code:
    | "INVALID_FILE_NAME"
    | "EMPTY_CSV"
    | "MISSING_DATA_ROWS"
    | "UNCLOSED_QUOTE"
    | "COLUMN_COUNT_MISMATCH"
    | "MISSING_CASE_ID"
    | "DUPLICATE_CASE_ID"
    | "TOO_MANY_CASES";
  message: string;
};

export type TestingCsvPreviewResponse = {
  valid: boolean;
  hasRunnableCases: boolean;
  environmentId: TestingEnvironmentId;
  environmentKind: TestRunEnvironment;
  environmentName: string;
  registryMatched: boolean;
  connectionStatus: EnvironmentConnectionStatus;
  sourceKind: TestingSourceKind;
  fileName: string;
  sizeBytes: number;
  fileSha256: string;
  headers: string[];
  totalCases: number;
  mappedCount: number;
  translatedCount: number;
  blockedCount: number;
  errors: CsvValidationError[];
  cases: TestingPreviewCase[];
  scenarios: ApprovedScenario[];
  environments: RegisteredTestEnvironment[];
};

export const previewJobVersionSchema = z.strictObject({
  sourceKind: z.literal("job_version"),
  environmentId: testingEnvironmentIdSchema.optional().default(SYNTHETIC_ENVIRONMENT_ID),
  jobId: uuidSchema,
  deliverableId: uuidSchema,
  versionId: uuidSchema,
});

export const createTestingRunFromJobVersionSchema = z.strictObject({
  sourceKind: z.literal("job_version"),
  environmentId: testingEnvironmentIdSchema.optional().default(SYNTHETIC_ENVIRONMENT_ID),
  jobId: uuidSchema,
  deliverableId: uuidSchema,
  versionId: uuidSchema,
  note: z.string().trim().max(500).optional().default(""),
  selectedCases: z.array(testRunCaseSelectionSchema)
    .min(1)
    .max(TESTING_MAX_CASES_PER_RUN)
    .refine(items => new Set(items.map(i => i.caseKey)).size === items.length, {
      message: "caseKey tidak boleh duplikat dalam satu sesi.",
    })
    .optional(),
});

export const uploadedSelectedCasesSchema = z.array(testRunCaseSelectionSchema)
  .min(1)
  .max(TESTING_MAX_CASES_PER_RUN)
  .refine(items => new Set(items.map(i => i.caseKey)).size === items.length, {
    message: "caseKey tidak boleh duplikat dalam satu sesi.",
  });

export type BugReportDraft = {
  bugDraftId: string;
  fingerprint: string;
  status: "draft";
  environment: TestRunEnvironment;
  testEnvironmentId?: string | null;
  caseKey: string;
  scenarioId: string;
  title: string;
  expected: string;
  actual: string;
  evidenceSummary: string;
  firstRunId: string;
  latestRunId: string;
  occurrenceCount: number;
  createdAt: string;
  updatedAt: string;
  linkedRunIds?: string[];
};

export type TestingRunCase = TestRunCase & {
  errorMessage?: string;
  evidenceUrl?: string;
  evidenceSummary: string;
  bugDraftId: string | null;
  actionPlan?: StructuredFixturePlan | null;
  stagingPlan?: StagingReadonlyPlan | null;
  translationReason?: string;
};

export type TestingRun = Omit<TestRun, "jobId" | "executionId" | "deliverableId" | "versionId" | "cases"> & {
  automationStatus?: z.infer<typeof import("./test-runs").automationRunStatusSchema>;
  deliveryStatus?: "not_applicable" | "pending" | "sending" | "accepted" | "rejected" | "unknown";
  summary?: string;
  lastError?: string | null;
  version?: number;
  sourceKind: TestingSourceKind;
  csvSourceId: string | null;
  testEnvironmentId: string | null;
  environmentName: string;
  environmentBaseUrl: string;
  jobId: string | null;
  executionId: string | null;
  deliverableId: string | null;
  versionId: string | null;
  exportCsvUrl: string;
  sourceCsvUrl: string;
  cases?: TestingRunCase[];
  bugDrafts?: BugReportDraft[];
};

export type ExistingTestCaseVersionOption = {
  jobId: string;
  targetUrl: string;
  deliverableId: string;
  versionId: string;
  versionNumber: number;
  fileName: string;
  sizeBytes: number;
  sha256: string;
  documentStatus: "draft" | "final";
  isActive: boolean;
  readyAt: string;
};

export type TestingCatalogResponse = {
  selectedEnvironmentId: TestingEnvironmentId;
  environments: RegisteredTestEnvironment[];
  scenarios: ApprovedScenario[];
  stagingScenarios: ApprovedScenario[];
  existingSources: ExistingTestCaseVersionOption[];
};

export const automationQaCaseResultSchema = z.strictObject({
  caseKey: z.string().trim().min(1).max(120),
  scenarioId: z.string().trim().min(1).max(80).nullable(),
  status: z.enum(["passed", "failed", "blocked", "skipped"]),
  expected: z.string().max(1000),
  actual: z.string().max(2000),
  evidenceSummary: z.string().max(1000).default(""),
  blockReason: z.string().max(500).default(""),
  runnerError: z.string().max(500).optional(),
  durationMs: z.number().int().min(0).max(3_600_000),
  startedAt: z.string().datetime(),
  finishedAt: z.string().datetime(),
});

export const automationQaStructuredResultSchema = z.strictObject({
  schemaVersion: z.literal(1),
  runId: uuidSchema,
  environmentId: testingEnvironmentIdSchema,
  results: z.array(automationQaCaseResultSchema).min(1).max(TESTING_MAX_CASES_PER_RUN),
});

export type AutomationQaStructuredResult = z.infer<typeof automationQaStructuredResultSchema>;
