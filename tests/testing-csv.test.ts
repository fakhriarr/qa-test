import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  automationQaStructuredResultSchema,
  createTestingEnvironmentSchema,
  createTestingRunFromJobVersionSchema,
  type RegisteredTestEnvironment,
} from "../src/contracts/testing";
import {
  buildResultExportCsv,
  normalizeAutomationQaResults,
  sanitizeCsvCellForExport,
  validateAndPreviewCsv,
} from "../src/server/testing-csv";
import {
  executeRegisteredStagingCases,
  performStagingConnectionCheck,
  readStagingRegistryConfig,
  type StagingPageFetcher,
} from "../src/server/testing-staging";
import {
  executeStructuredFixturePlan,
  translateCsvCaseForStaging,
  translateCsvCaseToFixturePlan,
} from "../src/server/testing-translator";

const JOB_ID = "11111111-1111-4111-8111-111111111111";
const DELIV_ID = "33333333-3333-4333-8333-333333333333";
const VER_ID = "44444444-4444-4444-8444-444444444444";

const syntheticCsv = [
  "Test Case ID,Module,Title,Expected Result,Priority",
  'FX-REQ-001,Request,"Validasi draf & submit sintetis","Draf valid dan submit lulus",High',
  'FX-FAIL-001,Cart,"=CMD|\' /C calc\'!A0 Banner keranjang kosong","Menampilkan pesan Keranjang belanja kosong",Medium',
  'TC-UNMAPPED-001,Landing,"Cek tombol eksternal https://untrusted.example.invalid","Harus terblokir tanpa skenario",Low',
  'TC-SKIP-001,Auth,"Kasus dilewati pemilik","Dilewati oleh pemilik",Low',
].join("\n") + "\n";

test("validateAndPreviewCsv parses valid CSV and reports mapped vs blocked counts", () => {
  const preview = validateAndPreviewCsv(syntheticCsv, "px-cases.csv", "uploaded_csv");
  assert.equal(preview.valid, true);
  assert.equal(preview.errors.length, 0);
  assert.equal(preview.totalCases, 4);
  assert.equal(preview.mappedCount, 2);
  assert.equal(preview.blockedCount, 2);
  assert.equal(preview.cases[0].caseKey, "FX-REQ-001");
  assert.equal(preview.cases[0].rowIndex, 1);
  assert.equal(preview.cases[0].suggestedScenarioId, "fixture_request_draft_validation");
  assert.equal(preview.cases[1].suggestedScenarioId, "fixture_empty_cart_assertion_sample");
  assert.equal(preview.cases[2].suggestedScenarioId, null);
});

test("validateAndPreviewCsv reports precise row and column errors for invalid CSV inputs", () => {
  const badExt = validateAndPreviewCsv(syntheticCsv, "cases.xlsx", "uploaded_csv");
  assert.equal(badExt.valid, false);
  assert.equal(badExt.errors[0].code, "INVALID_FILE_NAME");

  const traversal = validateAndPreviewCsv(syntheticCsv, "../cases.csv", "uploaded_csv");
  assert.equal(traversal.valid, false);
  assert.equal(traversal.errors[0].code, "INVALID_FILE_NAME");

  const empty = validateAndPreviewCsv("   \n", "empty.csv", "uploaded_csv");
  assert.equal(empty.valid, false);
  assert.equal(empty.errors[0].code, "EMPTY_CSV");

  const headerOnly = validateAndPreviewCsv("Test Case ID,Title\n", "header.csv", "uploaded_csv");
  assert.equal(headerOnly.valid, false);
  assert.equal(headerOnly.errors[0].code, "MISSING_DATA_ROWS");

  const unclosedQuote = validateAndPreviewCsv(
    'Test Case ID,Title\nTC-001,"Unclosed title\n',
    "unclosed.csv",
    "uploaded_csv",
  );
  assert.equal(unclosedQuote.valid, false);
  assert.equal(unclosedQuote.errors[0].code, "UNCLOSED_QUOTE");
  assert.equal(unclosedQuote.errors[0].row, 2);

  const colMismatch = validateAndPreviewCsv(
    "Test Case ID,Module,Title\nTC-001,Auth,Login,EXTRA\n",
    "mismatch.csv",
    "uploaded_csv",
  );
  assert.equal(colMismatch.valid, false);
  assert.equal(colMismatch.errors[0].code, "COLUMN_COUNT_MISMATCH");
  assert.equal(colMismatch.errors[0].row, 2);
  assert.equal(colMismatch.errors[0].column, 4);

  const missingId = validateAndPreviewCsv(
    "Test Case ID,Module,Title\n,Auth,Tanpa ID\n",
    "missing-id.csv",
    "uploaded_csv",
  );
  assert.equal(missingId.valid, false);
  assert.equal(missingId.errors[0].code, "MISSING_CASE_ID");
  assert.equal(missingId.errors[0].row, 2);
  assert.equal(missingId.errors[0].column, 1);

  const dupId = validateAndPreviewCsv(
    "Test Case ID,Module,Title\nTC-001,Auth,Satu\nTC-001,Auth,Duplikat\n",
    "dup.csv",
    "uploaded_csv",
  );
  assert.equal(dupId.valid, false);
  assert.equal(dupId.errors[0].code, "DUPLICATE_CASE_ID");
  assert.equal(dupId.errors[0].row, 3);
  assert.equal(dupId.errors[0].column, 1);

  const manyRows = ["Test Case ID,Title"];
  for (let i = 1; i <= 201; i++) {
    manyRows.push(`TC-${String(i).padStart(3, "0")},Case ${i}`);
  }
  const tooMany = validateAndPreviewCsv(manyRows.join("\n") + "\n", "many.csv", "uploaded_csv");
  assert.equal(tooMany.valid, false);
  assert.equal(tooMany.errors[0].code, "TOO_MANY_CASES");
});

test("sanitizeCsvCellForExport and buildResultExportCsv neutralize formula injection and append result columns", () => {
  assert.equal(sanitizeCsvCellForExport("=1+1"), "'=1+1");
  assert.equal(sanitizeCsvCellForExport("+SUM(A1:A2)"), "'+SUM(A1:A2)");
  assert.equal(sanitizeCsvCellForExport("-2+3"), "'-2+3");
  assert.equal(sanitizeCsvCellForExport("@HYPERLINK(1)"), "'@HYPERLINK(1)");
  assert.equal(sanitizeCsvCellForExport("  =CMD()"), "'  =CMD()");
  assert.equal(sanitizeCsvCellForExport("\t=1"), "'\t=1");
  assert.equal(sanitizeCsvCellForExport("\r=1"), "\"'\r=1\"");
  assert.equal(sanitizeCsvCellForExport("Normal value"), "Normal value");

  const exported = buildResultExportCsv(syntheticCsv, [
    {
      caseKey: "FX-REQ-001",
      status: "passed",
      scenarioId: "fixture_request_draft_validation",
      actual: "Lulus",
      blockReason: "",
      evidenceSummary: "Fixture request_draft_validation: status=passed",
      bugDraftId: null,
      durationMs: 2,
      finishedAt: "2026-11-30T06:00:00.000Z",
    },
    {
      caseKey: "FX-FAIL-001",
      status: "failed",
      scenarioId: "fixture_empty_cart_assertion_sample",
      actual: "=EVIL_ACTUAL()",
      blockReason: "",
      evidenceSummary: "@EVIL_EVIDENCE",
      bugDraftId: "88888888-8888-4888-8888-888888888888",
      durationMs: 3,
      finishedAt: "2026-11-30T06:00:01.000Z",
    },
  ]);

  const lines = exported.trimEnd().split("\r\n");
  assert.equal(lines.length, 5);
  assert.match(lines[0], /Execution Status,Scenario ID,Actual Result,Block Reason,Evidence Summary,Bug Draft ID,Duration \(ms\),Executed At$/);
  assert.match(lines[2], /'=CMD\|/);
  assert.match(lines[2], /'=EVIL_ACTUAL\(\)/);
  assert.match(lines[2], /'@EVIL_EVIDENCE/);
  assert.match(lines[2], /88888888-8888-4888-8888-888888888888/);
});

test("normalizeAutomationQaResults blocks runner errors/unregistered scenarios and gates bug drafts on evidence", () => {
  const ts = "2026-11-30T06:00:00.000Z";
  const payload = automationQaStructuredResultSchema.parse({
    schemaVersion: 1,
    runId: "99999999-9999-4999-8999-999999999999",
    environmentId: "synthetic_fixture",
    results: [
      {
        caseKey: "FX-FAIL-001",
        scenarioId: "fixture_empty_cart_assertion_sample",
        status: "failed",
        expected: "Keranjang belanja kosong",
        actual: "Mismatch",
        evidenceSummary: "Assertion diff: expected 'Keranjang belanja kosong', got '0 items'",
        durationMs: 12,
        startedAt: ts,
        finishedAt: ts,
      },
      {
        caseKey: "FX-FAIL-NO-EVIDENCE",
        scenarioId: "fixture_empty_cart_assertion_sample",
        status: "failed",
        expected: "Keranjang belanja kosong",
        actual: "Mismatch without evidence",
        evidenceSummary: "",
        durationMs: 5,
        startedAt: ts,
        finishedAt: ts,
      },
      {
        caseKey: "FX-RUNNER-ERR",
        scenarioId: "fixture_request_draft_validation",
        status: "failed",
        expected: "Valid",
        actual: "Should become blocked",
        runnerError: "Browser timeout",
        evidenceSummary: "stack trace",
        durationMs: 30000,
        startedAt: ts,
        finishedAt: ts,
      },
      {
        caseKey: "FX-UNKNOWN",
        scenarioId: "unregistered_custom_script",
        status: "passed",
        expected: "Unknown",
        actual: "Must not pass",
        evidenceSummary: "none",
        durationMs: 1,
        startedAt: ts,
        finishedAt: ts,
      },
    ],
  });

  const normalized = normalizeAutomationQaResults(payload);
  assert.equal(normalized[0].status, "failed");
  assert.equal(normalized[0].eligibleForBugDraft, true);

  assert.equal(normalized[1].status, "failed");
  assert.equal(normalized[1].eligibleForBugDraft, false);

  assert.equal(normalized[2].status, "blocked");
  assert.equal(normalized[2].eligibleForBugDraft, false);
  assert.match(normalized[2].blockReason, /Browser timeout/);

  assert.equal(normalized[3].status, "blocked");
  assert.equal(normalized[3].eligibleForBugDraft, false);
  assert.match(normalized[3].blockReason, /tidak terdaftar|pradefinisi/i);
});

test("createTestingRunFromJobVersionSchema rejects client-supplied outcome fields", () => {
  assert.equal(createTestingRunFromJobVersionSchema.safeParse({
    sourceKind: "job_version",
    jobId: JOB_ID,
    deliverableId: DELIV_ID,
    versionId: VER_ID,
    selectedCases: [{ caseKey: "FX-REQ-001", scenarioId: "fixture_request_draft_validation", status: "passed" }],
  }).success, false);
});

test("migration 009 enforces owner-only RLS, server-side provenance, and zero service_role references", () => {
  const sql = readFileSync(new URL("../supabase/migrations/009_qa_testing_menu.sql", import.meta.url), "utf8");
  assert.equal(/service_role/i.test(sql), false, "must not reference service_role");
  assert.match(sql, /ALTER TABLE public\.qa_testing_csv_sources ENABLE ROW LEVEL SECURITY;/);
  assert.match(sql, /ALTER TABLE public\.qa_bug_report_drafts ENABLE ROW LEVEL SECURITY;/);
  assert.match(sql, /ALTER TABLE public\.qa_bug_report_draft_links ENABLE ROW LEVEL SECURITY;/);
  assert.match(sql, /GRANT SELECT ON public\.qa_testing_csv_sources TO authenticated;/);
  assert.match(sql, /GRANT SELECT ON public\.qa_bug_report_drafts, public\.qa_bug_report_draft_links TO authenticated;/);
  assert.equal(/GRANT\s+(?:INSERT|UPDATE|DELETE)\s+ON\s+public\.qa_(?:testing_csv_sources|bug_report_drafts|bug_report_draft_links)/i.test(sql), false);
  assert.match(sql, /CREATE OR REPLACE FUNCTION public\.qa_execute_testing_run\(\s*p_run uuid\s*\)/);
  assert.match(sql, /REVOKE ALL ON FUNCTION public\.qa_run_approved_fixture_scenario\(text, boolean, text\),\s*public\.qa_link_failure_bug_draft/);
  assert.equal(/GRANT\s+EXECUTE\s+ON\s+FUNCTION[^;]*(?:qa_run_approved_fixture_scenario|qa_link_failure_bug_draft)/i.test(sql), false);
});

test("getTestingCatalog selects qa_jobs.input instead of nonexistent qa_jobs.target_url", () => {
  const testingSrc = readFileSync(new URL("../src/server/testing.ts", import.meta.url), "utf8");
  assert.equal(/from\("qa_jobs"\)\.select\([^)]*target_url/i.test(testingSrc), false, "qa_jobs does not have a target_url column");
  assert.match(testingSrc, /from\("qa_jobs"\)\.select\("job_id,input"\)/);
});

test("bounded CSV translator maps functional steps/expected to validated fixture actions and blocks ambiguous/unsafe/real-Unity rows", () => {
  const translatedPass = translateCsvCaseToFixturePlan({
    caseKey: "WEB-NAV-001",
    module: "Pricing",
    title: "Buka halaman harga dari beranda",
    steps: "Buka halaman beranda lalu klik menu Harga",
    expected: 'Halaman harga terbuka dan menampilkan judul "Harga & Paket Fixture"',
  });
  assert.equal(translatedPass.translationStatus, "translated");
  assert.equal(translatedPass.scenarioId, "fixture_structured_steps");
  assert.ok(translatedPass.actionPlan);
  const passExec = executeStructuredFixturePlan(translatedPass.actionPlan, false, "Halaman harga terbuka");
  assert.equal(passExec.status, "passed");
  assert.match(passExec.evidenceSummary, /fixture\[\/pricing\]/);

  const translatedFail = translateCsvCaseToFixturePlan({
    caseKey: "WEB-CART-002",
    module: "Cart",
    title: "Cek pesan keranjang kosong",
    steps: "Buka halaman keranjang",
    expected: 'Menampilkan teks "Keranjang belanja kosong"',
  });
  assert.equal(translatedFail.translationStatus, "translated");
  assert.ok(translatedFail.actionPlan);
  const failExec = executeStructuredFixturePlan(translatedFail.actionPlan, false, "Keranjang belanja kosong");
  assert.equal(failExec.status, "failed");
  assert.match(failExec.actual, /tidak ditemukan/i);
  assert.match(failExec.evidenceSummary, /matched=false/);

  const unityBlocked = translateCsvCaseToFixturePlan({
    caseKey: "UNITY-001",
    module: "WebGL",
    title: "Render 3D WebGL di Unity Editor",
    steps: "Buka https://unity.com/download dan jalankan WebGL 3D render",
    expected: "Scene 3D tampil",
  });
  assert.equal(unityBlocked.translationStatus, "blocked");
  assert.equal(unityBlocked.scenarioId, null);
  assert.equal(unityBlocked.actionPlan, null);
  assert.ok(unityBlocked.blockReason.length > 0);

  const securityBlocked = translateCsvCaseToFixturePlan({
    caseKey: "SEC-001",
    module: "Auth",
    title: "Uji SQL injection pada login",
    steps: "Masukkan payload SQL injection ke form",
    expected: "Ditolak",
  });
  assert.equal(securityBlocked.translationStatus, "blocked");
  assert.match(securityBlocked.blockReason, /keamanan|eksploit/i);

  const ambiguousBlocked = translateCsvCaseToFixturePlan({
    caseKey: "AMB-001",
    module: "Misc",
    title: "Cek tampilan",
    steps: "Periksa saja",
    expected: "Sesuai ekspektasi",
  });
  assert.equal(ambiguousBlocked.translationStatus, "blocked");
  assert.equal(ambiguousBlocked.actionPlan, null);

  const csvWithSteps = [
    "Test Case ID,Module,Title,Steps,Expected Result",
    'WEB-NAV-001,Pricing,"Navigasi harga","Buka halaman beranda lalu klik menu Harga","Halaman harga terbuka dan menampilkan judul ""Harga & Paket Fixture"""',
    'WEB-CART-002,Cart,"Pesan keranjang kosong","Buka halaman keranjang","Menampilkan teks ""Keranjang belanja kosong"""',
    'UNITY-001,WebGL,"Cek Unity nyata","Buka https://unity.com/ dan uji WebGL","Tampil"',
  ].join("\n") + "\n";

  const preview = validateAndPreviewCsv(csvWithSteps, "website-cases.csv", "uploaded_csv");
  assert.equal(preview.valid, true);
  assert.equal(preview.hasRunnableCases, true);
  assert.equal(preview.totalCases, 3);
  assert.equal(preview.mappedCount, 2);
  assert.equal(preview.translatedCount, 2);
  assert.equal(preview.blockedCount, 1);
  assert.equal(preview.cases[0].translationStatus, "translated");
  assert.equal(preview.cases[2].translationStatus, "blocked");

  const allBlockedCsv = [
    "Test Case ID,Module,Title,Steps,Expected Result",
    'UNITY-001,WebGL,"Cek Unity nyata","Buka https://unity.com/ dan uji WebGL","Tampil"',
  ].join("\n") + "\n";
  const blockedPreview = validateAndPreviewCsv(allBlockedCsv, "unity-only.csv", "uploaded_csv");
  assert.equal(blockedPreview.valid, true);
  assert.equal(blockedPreview.hasRunnableCases, false);
  assert.equal(blockedPreview.mappedCount, 0);
  assert.equal(blockedPreview.blockedCount, 1);
});

test("migration 010 enforces server-side structured fixture execution without client outcomes or service_role", () => {
  const sql = readFileSync(new URL("../supabase/migrations/010_qa_testing_structured_actions.sql", import.meta.url), "utf8");
  assert.equal(/service_role/i.test(sql), false, "must not reference service_role");
  assert.match(sql, /CREATE OR REPLACE FUNCTION public\.qa_execute_structured_fixture_plan\(/);
  assert.match(sql, /CREATE OR REPLACE FUNCTION public\.qa_execute_testing_run\(\s*p_run uuid\s*\)/);
  assert.match(sql, /REVOKE ALL ON FUNCTION public\.qa_execute_structured_fixture_plan\(jsonb, boolean, text, text\)/);
  assert.equal(/GRANT\s+EXECUTE\s+ON\s+FUNCTION[^;]*qa_execute_structured_fixture_plan/i.test(sql), false);
  assert.match(sql, /'fixture_structured_steps'/);
});

test("createTestingEnvironmentSchema normalizes public HTTPS base URLs and rejects unsafe or local targets", () => {
  const valid = createTestingEnvironmentSchema.safeParse({
    name: "  Unity Staging  ",
    baseUrl: "https://staging.unity-portal.net/app/",
  });
  assert.equal(valid.success, true);
  if (valid.success) {
    assert.equal(valid.data.name, "Unity Staging");
    assert.equal(valid.data.baseUrl, "https://staging.unity-portal.net/app");
    assert.equal(valid.data.setDefault, true);
  }

  for (const unsafeUrl of [
    "http://staging.unity-portal.net",
    "https://127.0.0.1",
    "https://192.168.1.50/app",
    "https://staging.localhost",
    "https://unity.internal",
    "https://fixture.example.invalid",
    "https://staging.unity-portal.net:8443",
    "https://user:secret@staging.unity-portal.net",
    "https://staging.unity-portal.net?token=abc",
    "https://staging.unity-portal.net#frag",
    "https://staging.unity-portal.net/../admin",
  ]) {
    assert.equal(
      createTestingEnvironmentSchema.safeParse({ name: "Bad", baseUrl: unsafeUrl }).success,
      false,
      `must reject ${unsafeUrl}`,
    );
  }
});

test("server staging registry governs connection check entry point, blocks unregistered origins without network, and rejects redirects", async () => {
  const calls: Array<{ origin: string; path: string }> = [];
  const mockFetcher: StagingPageFetcher = async (origin, path) => {
    calls.push({ origin, path });
    if (path === "/portal") {
      return {
        ok: true,
        statusCode: 200,
        html: "<!doctype html><html><head><title>Unity Staging Portal</title></head><body><h1>Welcome Unity QA</h1></body></html>",
        durationMs: 14,
      };
    }
    return {
      ok: false,
      reason: "redirect_blocked",
      statusCode: 302,
      message: "Target mengembalikan redirect HTTP 302; redirect diblokir sesuai kebijakan keamanan.",
      durationMs: 8,
    };
  };

  // 1. Unconfigured registry -> unregistered_target, 0 network calls.
  const emptyRegistry = readStagingRegistryConfig({});
  assert.equal(emptyRegistry.enabled, false);
  const unregCheck = await performStagingConnectionCheck({
    environmentId: "aaaaaaaa-aaaa-4aaa-8aaa-000000000001",
    originUrl: "https://staging.unity-portal.net",
    registry: emptyRegistry,
    fetcher: mockFetcher,
  });
  assert.equal(unregCheck.status, "unregistered_target");
  assert.equal(unregCheck.reachable, false);
  assert.equal(unregCheck.registryMatched, false);
  assert.equal(calls.length, 0);

  // 2. Configured registry with fixed entryPath="/portal" and marker="Unity".
  const configuredRegistry = readStagingRegistryConfig({
    QA_STAGING_TARGET_ORIGIN: "https://staging.unity-portal.net",
    QA_STAGING_ENTRY_PATH: "/portal",
    QA_STAGING_ENTRY_MARKER: "Unity",
  });
  assert.equal(configuredRegistry.enabled, true);

  // Different saved origin -> blocked without calling fetcher!
  const mismatchCheck = await performStagingConnectionCheck({
    environmentId: "aaaaaaaa-aaaa-4aaa-8aaa-000000000002",
    originUrl: "https://other.unity-portal.net",
    registry: configuredRegistry,
    fetcher: mockFetcher,
  });
  assert.equal(mismatchCheck.status, "unregistered_target");
  assert.equal(calls.length, 0);

  // Matched origin -> calls ONLY server-configured ("https://staging.unity-portal.net", "/portal")
  const readyCheck = await performStagingConnectionCheck({
    environmentId: "aaaaaaaa-aaaa-4aaa-8aaa-000000000001",
    originUrl: "https://staging.unity-portal.net",
    registry: configuredRegistry,
    fetcher: mockFetcher,
  });
  assert.equal(readyCheck.status, "ready");
  assert.equal(readyCheck.reachable, true);
  assert.equal(readyCheck.registryMatched, true);
  assert.equal(readyCheck.checkedPath, "/portal");
  assert.equal(readyCheck.pageTitle, "Unity Staging Portal");
  assert.equal(readyCheck.markerMatched, true);
  assert.deepEqual(calls, [{ origin: "https://staging.unity-portal.net", path: "/portal" }]);

  // Redirect on entry path -> connection_blocked
  const redirectRegistry = readStagingRegistryConfig({
    QA_STAGING_TARGET_ORIGIN: "https://staging.unity-portal.net",
    QA_STAGING_ENTRY_PATH: "/redirect-me",
  });
  const redirectCheck = await performStagingConnectionCheck({
    environmentId: "aaaaaaaa-aaaa-4aaa-8aaa-000000000001",
    originUrl: "https://staging.unity-portal.net",
    registry: redirectRegistry,
    fetcher: mockFetcher,
  });
  assert.equal(redirectCheck.status, "connection_blocked");
  assert.equal(redirectCheck.reachable, false);
  assert.equal(redirectCheck.httpStatus, 302);
});

test("staging translator and runner execute fixed read-only checks, deduplicate route GETs, and mark connection faults as blocked", async () => {
  const stagingEnv: RegisteredTestEnvironment = {
    environmentId: "bbbbbbbb-bbbb-4bbb-8bbb-000000000001",
    kind: "registered_staging",
    name: "Unity Staging",
    label: "Unity Staging",
    description: "Unity Staging read-only",
    baseUrl: "https://staging.unity-portal.net/ignored-ui-subpath",
    originUrl: "https://staging.unity-portal.net",
    mode: "registered_staging_readonly",
    isBuiltIn: false,
    isRealTarget: true,
    isDefault: true,
    ready: true,
    registryMatched: true,
    checkedEntryPath: "/",
    connectionStatus: "ready",
    connectionMessage: "Ready",
    lastCheckedTitle: "Unity Staging Home",
    lastCheckedAt: "2026-11-30T10:00:00.000Z",
    createdAt: "2026-11-30T10:00:00.000Z",
    updatedAt: "2026-11-30T10:00:00.000Z",
  };

  // Foreign origin, interactive WebGL/login, security probing, and unmapped path are all blocked in preview.
  assert.equal(translateCsvCaseForStaging({
    caseKey: "U-SEC",
    module: "Auth",
    title: "SQL injection test",
    steps: "Kirim SQL injection",
    expected: "Ditolak",
  }, stagingEnv.originUrl).translationStatus, "blocked");

  assert.equal(translateCsvCaseForStaging({
    caseKey: "U-FOREIGN",
    module: "External",
    title: "Buka domain pihak ketiga",
    steps: "Buka https://evil.other-domain.org/pricing",
    expected: 'Menampilkan judul "Pricing"',
  }, stagingEnv.originUrl).translationStatus, "blocked");

  assert.equal(translateCsvCaseForStaging({
    caseKey: "U-PATH",
    module: "Admin",
    title: "Buka rute admin tak terdaftar",
    steps: "Buka /secret-admin-panel",
    expected: 'Menampilkan judul "Admin"',
  }, stagingEnv.originUrl).translationStatus, "blocked");

  const stagingCsv = [
    "Case ID,Module,Title,Steps,Expected Result",
    'STG-HOME-01,Home,"Halaman utama terbuka","Buka halaman utama","Halaman utama terbuka"',
    'STG-PRICE-01,Pricing,"Judul halaman pricing","Buka halaman /pricing","Menampilkan judul ""Unity Plans & Pricing"""',
    'STG-PRICE-02,Pricing,"Copy paket Enterprise Plus (mismatch)","Buka halaman /pricing","Menampilkan teks ""Enterprise Plus Unlimited"""',
    'STG-CART-TIMEOUT,Cart,"Halaman keranjang saat timeout","Buka halaman /cart","Menampilkan teks ""Your Cart"""',
    'STG-WEBGL-01,Editor,"Klik tombol WebGL 3D","Klik tombol Play pada WebGL 3D canvas","Scene tampil"',
  ].join("\n") + "\n";

  const preview = validateAndPreviewCsv(stagingCsv, "unity-staging.csv", "uploaded_csv", {
    environment: stagingEnv,
    environments: [stagingEnv],
  });
  assert.equal(preview.valid, true);
  assert.equal(preview.environmentKind, "registered_staging");
  assert.equal(preview.mappedCount, 4);
  assert.equal(preview.translatedCount, 4);
  assert.equal(preview.blockedCount, 1);
  assert.equal(preview.cases[4].translationStatus, "blocked");

  const fetchCalls: string[] = [];
  const mockFetcher: StagingPageFetcher = async (origin, path) => {
    // Verify UI subpath ("/ignored-ui-subpath") is NEVER used; only server registry origin + fixed route!
    assert.equal(origin, "https://staging.unity-portal.net");
    fetchCalls.push(path);
    if (path === "/") {
      return {
        ok: true,
        statusCode: 200,
        html: "<html><head><title>Unity Staging Home</title></head><body><h1>Build Together</h1></body></html>",
        durationMs: 10,
      };
    }
    if (path === "/pricing") {
      return {
        ok: true,
        statusCode: 200,
        html: "<html><head><title>Unity Plans &amp; Pricing</title></head><body><h1>Choose Plan</h1><p>Unity Pro and Personal</p></body></html>",
        durationMs: 12,
      };
    }
    return {
      ok: false,
      reason: "timeout_or_network",
      statusCode: null,
      message: "Target staging tidak dapat dijangkau dalam batas waktu 4 detik.",
      durationMs: 4000,
    };
  };

  const registry = readStagingRegistryConfig({
    QA_STAGING_TARGET_ORIGIN: "https://staging.unity-portal.net",
  });
  const executed = await executeRegisteredStagingCases({
    originUrl: stagingEnv.originUrl,
    registry,
    fetcher: mockFetcher,
    cases: preview.cases.map(c => ({
      caseKey: c.caseKey,
      scenarioId: c.suggestedScenarioId,
      skipRequested: false,
      referenceExpected: c.expected,
      stagingPlan: c.stagingPlan ?? null,
      translationReason: c.blockReason,
    })),
  });

  // /pricing was used by 2 cases, but fetched only ONCE!
  assert.deepEqual(fetchCalls, ["/", "/pricing", "/cart"]);

  assert.equal(executed[0].status, "passed");
  assert.equal(executed[1].status, "passed");

  // Assertion mismatch on HTTP 200 -> failed WITH evidence (eligible for Bug Report draft)
  assert.equal(executed[2].status, "failed");
  assert.ok(executed[2].evidenceSummary.length > 0);

  // Network timeout on /cart -> blocked WITHOUT evidence (never creates false Bug Report draft!)
  assert.equal(executed[3].status, "blocked");
  assert.equal(executed[3].evidenceSummary, "");
  assert.match(executed[3].blockReason, /Gangguan koneksi/i);

  // Unsupported WebGL case -> blocked
  assert.equal(executed[4].status, "blocked");
  assert.equal(executed[4].evidenceSummary, "");
});

test("migration 011 enforces owner-scoped environments, closed staging lease table, and zero service_role references", () => {
  const sql = readFileSync(new URL("../supabase/migrations/011_qa_testing_environments_staging.sql", import.meta.url), "utf8");
  assert.equal(/service_role/i.test(sql), false, "must not reference service_role");
  assert.match(sql, /ALTER TABLE public\.qa_test_environments ENABLE ROW LEVEL SECURITY;/);
  assert.match(sql, /GRANT SELECT ON public\.qa_test_environments TO authenticated;/);
  assert.equal(/GRANT\s+(?:INSERT|UPDATE|DELETE)\s+ON\s+public\.qa_test_environments/i.test(sql), false);
  assert.match(sql, /ALTER TABLE public\.qa_staging_run_leases ENABLE ROW LEVEL SECURITY;/);
  assert.match(sql, /REVOKE ALL ON public\.qa_staging_run_leases FROM PUBLIC, anon, authenticated;/);
  assert.equal(/GRANT\s+(?:SELECT|INSERT|UPDATE|DELETE|ALL)\s+ON\s+public\.qa_staging_run_leases/i.test(sql), false);
  assert.match(sql, /CREATE OR REPLACE FUNCTION public\.qa_claim_staging_testing_run\(/);
  assert.match(sql, /CREATE OR REPLACE FUNCTION public\.qa_complete_staging_testing_run\(/);
});
