import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { HttpError } from "../src/components/api-client";
import {
  automationPlaywrightBundleDownloadPath,
  automationUpdatedWorkbookDownloadPath,
  buildAutomationJobVersionRunRequest,
  buildAutomationUploadRunForm,
  buildPromoteAutomationWorkbookRequest,
  buildRetryAutomationRunRequest,
  explainAutomationError,
  parseContentDispositionFileName,
  parseScopeUrlsText,
  safeEvidenceUrl,
  validateAutomationOptionsInput,
} from "../src/components/testing-xlsx-client";

const JOB_ID = "11111111-1111-4111-8111-111111111111";
const DEL_ID = "22222222-2222-4222-8222-222222222222";
const VER_ID = "33333333-3333-4333-8333-333333333333";
const RUN_ID = "44444444-4444-4444-8444-444444444444";

test("validateAutomationOptionsInput mengunci production ke readonly tanpa submit formulir", () => {
  const result = validateAutomationOptionsInput({
    environment: "production",
    targetUrl: "https://app.example.com",
    scopeUrlsText: "",
    prohibitions: "Jangan ubah data",
    securityMode: "functional",
    allowFormSubmit: true,
  });
  assert.equal(result.ok, true);
  if (result.ok) {
    assert.equal(result.options.environment, "production");
    assert.deepEqual(result.options.securityPolicy, { mode: "readonly", allowFormSubmit: false });
    assert.deepEqual(result.options.scopeUrls, ["https://app.example.com"]);
  }
});

test("validateAutomationOptionsInput menolak scopeUrls lintas origin atau non-HTTPS", () => {
  const crossOrigin = validateAutomationOptionsInput({
    environment: "staging",
    targetUrl: "https://staging.example.com",
    scopeUrlsText: "https://staging.example.com/login\nhttps://other.example.com/app",
    prohibitions: "",
    securityMode: "functional",
    allowFormSubmit: true,
  });
  assert.equal(crossOrigin.ok, false);

  const nonHttps = validateAutomationOptionsInput({
    environment: "staging",
    targetUrl: "http://staging.example.com",
    scopeUrlsText: "http://staging.example.com",
    prohibitions: "",
    securityMode: "readonly",
    allowFormSubmit: false,
  });
  assert.equal(nonHttps.ok, false);

  assert.deepEqual(
    parseScopeUrlsText("https://staging.example.com/\nhttps://staging.example.com/pricing", "https://staging.example.com"),
    ["https://staging.example.com/", "https://staging.example.com/pricing"],
  );
});

test("buildAutomationJobVersionRunRequest dan buildAutomationUploadRunForm sesuai kontrak backend", () => {
  const validated = validateAutomationOptionsInput({
    environment: "staging",
    targetUrl: "https://staging.example.com",
    scopeUrlsText: "https://staging.example.com/dashboard",
    prohibitions: "Hindari delete",
    securityMode: "functional",
    allowFormSubmit: true,
  });
  assert.equal(validated.ok, true);
  if (!validated.ok) return;

  const jsonReq = buildAutomationJobVersionRunRequest({
    jobId: JOB_ID,
    deliverableId: DEL_ID,
    versionId: VER_ID,
    options: validated.options,
    selectedCases: [{ caseKey: "TC-01" }],
    note: "Smoke test",
  });
  assert.equal(jsonReq.path, "/testing/automation/runs");
  assert.equal(jsonReq.method, "POST");
  const parsed = JSON.parse(jsonReq.body) as Record<string, unknown>;
  assert.equal(parsed.sourceKind, "job_version");
  assert.equal(parsed.mode, "openbot_playwright");
  assert.deepEqual(parsed.selectedCases, [{ caseKey: "TC-01", skip: false }]);

  const file = new File([new Uint8Array([80, 75, 3, 4])], "cases.xlsx", {
    type: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  });
  const form = buildAutomationUploadRunForm({
    file,
    options: validated.options,
    selectedCases: [{ caseKey: "TC-01" }],
    note: "Upload test",
  });
  assert.deepEqual([...form.keys()].sort(), ["file", "mode", "note", "options", "selectedCases"]);
  assert.equal(form.get("mode"), "openbot_playwright");
});

test("helper path retry, promote, artefak, content-disposition, dan sanitasi evidenceUrl", () => {
  assert.deepEqual(buildRetryAutomationRunRequest(RUN_ID), {
    path: `/testing/runs/${RUN_ID}/retry`,
    method: "POST",
  });
  assert.deepEqual(buildPromoteAutomationWorkbookRequest(RUN_ID), {
    path: `/testing/runs/${RUN_ID}/artifacts/updated-workbook/promote`,
    method: "POST",
  });
  assert.equal(
    automationUpdatedWorkbookDownloadPath(RUN_ID),
    `/api/v1/testing/runs/${RUN_ID}/artifacts/updated-workbook`,
  );
  assert.equal(
    automationPlaywrightBundleDownloadPath(RUN_ID),
    `/api/v1/testing/runs/${RUN_ID}/artifacts/playwright-bundle`,
  );
  assert.equal(parseContentDispositionFileName('attachment; filename="bundle.spec.ts"'), "bundle.spec.ts");
  assert.equal(parseContentDispositionFileName('attachment; filename="../secret.zip"'), ".._secret.zip");
  assert.equal(safeEvidenceUrl("https://cdn.example.com/shot.png"), "https://cdn.example.com/shot.png");
  assert.equal(safeEvidenceUrl("http://staging.example.com/trace"), "http://staging.example.com/trace");
  assert.equal(safeEvidenceUrl("javascript:alert(1)"), null);
  assert.equal(safeEvidenceUrl("data:text/html,<script>alert(1)</script>"), null);
  assert.equal(safeEvidenceUrl("https://user:pass@example.com/shot.png"), null);

  assert.match(
    explainAutomationError(new HttpError(404, "ARTIFACT_NOT_FOUND", "Not found"), "fallback"),
    /belum tersedia|belum diunggah/iu,
  );
});

test("komponen testing-workspace dan testing-run-detail aman dari dangerouslySetInnerHTML", () => {
  for (const file of ["src/components/testing-workspace.tsx", "src/components/testing-run-detail.tsx"]) {
    const src = readFileSync(file, "utf8");
    assert.doesNotMatch(src, /dangerouslySetInnerHTML|innerHTML/u);
  }
});
