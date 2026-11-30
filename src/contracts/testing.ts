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
export const STRUCTURED_SCENARIO_ID = "fixture_structured_steps";

export const fixturePageIdSchema = z.enum(["home", "pricing", "docs", "download", "cart", "contact"]);
export type FixturePageId = z.infer<typeof fixturePageIdSchema>;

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

export type CaseTranslationStatus = "mapped_legacy" | "translated" | "blocked";

export type TestingPreviewCase = CsvReferenceCase & {
  steps: string;
  translationStatus: CaseTranslationStatus;
  actionSummary: string;
  blockReason: string;
  actionPlan: StructuredFixturePlan | null;
};

export const testingSourceKindSchema = z.enum(["uploaded_csv", "job_version"]);
export type TestingSourceKind = z.infer<typeof testingSourceKindSchema>;

export const testingEnvironmentIdSchema = z.literal("synthetic_fixture");
export type TestingEnvironmentId = z.infer<typeof testingEnvironmentIdSchema>;

export type RegisteredTestEnvironment = {
  environmentId: TestingEnvironmentId;
  label: string;
  description: string;
  mode: TestRunMode;
  isRealTarget: false;
  ready: true;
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
  jobId: uuidSchema,
  deliverableId: uuidSchema,
  versionId: uuidSchema,
});

export const createTestingRunFromJobVersionSchema = z.strictObject({
  sourceKind: z.literal("job_version"),
  environmentId: testingEnvironmentIdSchema.default("synthetic_fixture"),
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
  evidenceSummary: string;
  bugDraftId: string | null;
  actionPlan?: StructuredFixturePlan | null;
  translationReason?: string;
};

export type TestingRun = Omit<TestRun, "jobId" | "executionId" | "deliverableId" | "versionId" | "cases"> & {
  sourceKind: TestingSourceKind;
  csvSourceId: string | null;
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
  environments: RegisteredTestEnvironment[];
  scenarios: ApprovedScenario[];
  existingSources: ExistingTestCaseVersionOption[];
};

// Trusted Automation QA structured result contract (for future registered-target integration).
// Restricted strictly to approved scenario IDs; runner/environment failures must map to 'blocked'.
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
