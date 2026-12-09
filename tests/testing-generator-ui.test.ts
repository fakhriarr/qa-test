import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { apiRequest, HttpError } from "../src/components/api-client";
import {
  REQUIREMENT_MAX_BYTES,
  REQUIREMENT_MIME_BY_EXT,
  buildGenerateWorkbookRequest,
  buildRequirementUploadForm,
  explainGeneratorError,
  explainRequirementError,
  isValidUuid,
  normalizeGeneratedWorkbookResult,
  resolveJobDeliveryGuidance,
  validateRequirementUploadCandidate,
} from "../src/components/testing-generator-client";

const JOB_ID = "11111111-1111-4111-8111-111111111111";
const DEL_ID = "22222222-2222-4222-8222-222222222222";
const REQ_ID = "33333333-3333-4333-8333-333333333333";
const VER_ID = "44444444-4444-4444-8444-444444444444";
const IDEM_KEY = "55555555-5555-4555-8555-555555555555";

test("validateRequirementUploadCandidate menerima DOCX/PDF <= 3 MiB, memberi catatan batas teks PDF (tanpa klaim PDF ditolak seluruhnya)", () => {
  const docxOk = validateRequirementUploadCandidate({
    name: "PRD_Dashboard.docx",
    size: 4096,
    type: REQUIREMENT_MIME_BY_EXT.docx,
  });
  assert.equal(docxOk.ok, true);
  if (docxOk.ok) {
    assert.equal(docxOk.extension, "docx");
    assert.equal(docxOk.warning, null);
  }

  const pdfOk = validateRequirementUploadCandidate({
    name: "Spec.pdf",
    size: 2048,
    type: REQUIREMENT_MIME_BY_EXT.pdf,
  });
  assert.equal(pdfOk.ok, true);
  if (pdfOk.ok) {
    assert.equal(pdfOk.extension, "pdf");
    assert.match(pdfOk.warning ?? "", /scan\/gambar tanpa teks/u);
    assert.doesNotMatch(pdfOk.warning ?? "", /REQUIREMENT_PDF_UNSUPPORTED/u);
  }

  assert.equal(
    validateRequirementUploadCandidate({ name: "Spec.pdf", size: 2048, type: "text/plain" }).ok,
    false,
  );
  assert.equal(
    validateRequirementUploadCandidate({ name: "TooBig.docx", size: REQUIREMENT_MAX_BYTES + 1, type: "" }).ok,
    false,
  );
  assert.equal(
    validateRequirementUploadCandidate({ name: "../escape.docx", size: 100, type: "" }).ok,
    false,
  );
  assert.equal(
    validateRequirementUploadCandidate({ name: "empty.docx", size: 0, type: "" }).ok,
    false,
  );
  assert.equal(
    validateRequirementUploadCandidate({ name: "notes.txt", size: 100, type: "text/plain" }).ok,
    false,
  );
});

test("buildRequirementUploadForm hanya mengirim 1 field file dan mengisi MIME bila kosong", () => {
  const raw = new File([new Uint8Array([0x50, 0x4b, 0x03, 0x04])], "spec.docx", { type: "" });
  const form = buildRequirementUploadForm(raw);
  assert.deepEqual([...form.keys()], ["file"]);
  const attached = form.get("file");
  assert.ok(attached instanceof File);
  assert.equal(attached.name, "spec.docx");
  assert.equal(attached.type, REQUIREMENT_MIME_BY_EXT.docx);
});

test("buildGenerateWorkbookRequest menyusun JSON strict dan header Idempotency-Key", () => {
  const minimal = buildGenerateWorkbookRequest(
    { jobId: JOB_ID, deliverableId: DEL_ID, productType: "dashboard", projectName: "   " },
    IDEM_KEY,
  );
  assert.equal(minimal.path, "/generator/workbooks");
  assert.equal(minimal.method, "POST");
  assert.equal(minimal.headers["Idempotency-Key"], IDEM_KEY);
  assert.deepEqual(JSON.parse(minimal.body), {
    jobId: JOB_ID,
    deliverableId: DEL_ID,
    productType: "dashboard",
  });

  const full = buildGenerateWorkbookRequest(
    {
      jobId: JOB_ID,
      deliverableId: DEL_ID,
      productType: "landing_page",
      projectName: "Portal Publik",
      requirementFileId: REQ_ID,
    },
    IDEM_KEY,
  );
  assert.deepEqual(JSON.parse(full.body), {
    jobId: JOB_ID,
    deliverableId: DEL_ID,
    productType: "landing_page",
    projectName: "Portal Publik",
    requirementFileId: REQ_ID,
  });
});

test("apiRequest memanggil /api/v1/requirements dan /api/v1/generator/workbooks dengan kontrak tepat", async () => {
  const originalFetch = globalThis.fetch;
  const seen: Array<{ url: string; method?: string; idem?: string | null }> = [];
  globalThis.fetch = async (input, init) => {
    const headers = new Headers(init?.headers);
    seen.push({ url: String(input), method: init?.method, idem: headers.get("idempotency-key") });
    return new Response(JSON.stringify({ ok: true }), {
      status: 201,
      headers: { "Content-Type": "application/json" },
    });
  };
  try {
    const reqFile = new File([new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x2d])], "spec.pdf", {
      type: REQUIREMENT_MIME_BY_EXT.pdf,
    });
    await apiRequest("/requirements", { method: "POST", body: buildRequirementUploadForm(reqFile) });
    const gen = buildGenerateWorkbookRequest(
      { jobId: JOB_ID, deliverableId: DEL_ID, productType: "dashboard", requirementFileId: REQ_ID },
      IDEM_KEY,
    );
    await apiRequest(gen.path, { method: gen.method, headers: gen.headers, body: gen.body });
    assert.deepEqual(seen, [
      { url: "/api/v1/requirements", method: "POST", idem: null },
      { url: "/api/v1/generator/workbooks", method: "POST", idem: IDEM_KEY },
    ]);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("normalizeGeneratedWorkbookResult menangani new_version replay, initial_deliverable v1, dan format requirement pdf", () => {
  const replay = normalizeGeneratedWorkbookResult({
    replay: true,
    mode: "new_version",
    version: {
      version_id: VER_ID,
      version_number: 3,
      file_name: "Test Case generated.xlsx",
      size_bytes: 12345,
      sha256: "a".repeat(64),
      downloadUrl: `/api/v1/jobs/${JOB_ID}/deliverables/${DEL_ID}/versions/${VER_ID}`,
    },
  });
  assert.equal(replay.replay, true);
  assert.equal(replay.versionId, VER_ID);
  assert.equal(replay.versionNumber, 3);
  assert.equal(replay.fileName, "Test Case generated.xlsx");
  assert.equal(replay.sizeBytes, 12345);
  assert.equal(replay.downloadUrl, `/api/v1/jobs/${JOB_ID}/deliverables/${DEL_ID}/versions/${VER_ID}`);

  const initialPdf = normalizeGeneratedWorkbookResult({
    replay: false,
    mode: "initial_deliverable",
    deliverable: {
      deliverableId: DEL_ID,
      fileName: "Test Case initial.xlsx",
      sizeBytes: 9000,
      sha256: "b".repeat(64),
      activeVersionNumber: 1,
      documentStatus: "draft",
      downloadUrl: `/api/v1/jobs/${JOB_ID}/deliverables/${DEL_ID}`,
    },
    generation: {
      engine: "rule_based_local",
      aiProvider: "none",
      productType: "dashboard",
      caseCount: 5,
      excludedByProhibitions: 1,
      requirement: { used: true, format: "pdf", statements: 3 },
      notes: ["Draf berbasis aturan."],
    },
  });
  assert.equal(initialPdf.mode, "initial_deliverable");
  assert.equal(initialPdf.versionNumber, 1);
  assert.equal(initialPdf.generation?.requirement.used, true);
  if (initialPdf.generation?.requirement.used) {
    assert.equal(initialPdf.generation.requirement.format, "pdf");
  }

  const unsafeUrl = normalizeGeneratedWorkbookResult({
    replay: false,
    mode: "initial_deliverable",
    deliverable: {
      deliverableId: DEL_ID,
      downloadUrl: "https://evil.example/a.xlsx",
    },
  });
  assert.equal(unsafeUrl.downloadUrl, null);
});

test("explainGeneratorError dan explainRequirementError memetakan error kontrak terbaru (PDF, migrasi 013/014, konflik)", () => {
  assert.match(explainGeneratorError(new HttpError(409, "ARTIFACT_CONFLICT", "x"), "fb"), /direservasi/u);
  assert.match(explainGeneratorError(new HttpError(409, "IDEMPOTENCY_CONFLICT", "x"), "fb"), /Idempotency-Key/u);
  assert.match(explainGeneratorError(new HttpError(503, "ARTIFACT_STORAGE_UNAVAILABLE", "x"), "fb"), /migrasi 014/u);
  assert.match(
    explainGeneratorError(
      new HttpError(422, "REQUIREMENT_UNREADABLE", "PDF tidak memiliki teks yang dapat diekstrak; OCR tidak didukung."),
      "fb",
    ),
    /OCR tidak didukung/u,
  );
  assert.match(explainGeneratorError(new HttpError(422, "REQUIREMENT_UNSAFE", "x"), "fb"), /DOCTYPE/u);
  assert.match(explainGeneratorError(new HttpError(422, "GENERATION_NO_CASES", "x"), "fb"), /larangan/u);
  assert.match(explainRequirementError(new HttpError(503, "REQUIREMENT_UPLOAD_FAILED", "x"), "fb"), /migrasi 013/u);
  assert.equal(isValidUuid(REQ_ID), true);
  assert.equal(isValidUuid("not-a-uuid"), false);
});

test("resolveJobDeliveryGuidance menyederhanakan alur ke auto-dispatch agent QA tanpa opsi Generator Workbook Lokal", () => {
  const allReadyLocal = resolveJobDeliveryGuidance({
    deliveryStatus: "not_sent",
    ready: 1,
    total: 1,
    legacy: false,
    hasTestCaseDeliverable: true,
  });
  assert.equal(allReadyLocal.mode, "ready_local");
  assert.equal(allReadyLocal.showDispatchCta, false);
  assert.match(allReadyLocal.deliverablesLede, /1 dari 1 dokumen siap diunduh/u);
  assert.doesNotMatch(allReadyLocal.deliverablesLede, /menunggu dikirim|workbook lokal/u);

  const partialLocal = resolveJobDeliveryGuidance({
    deliveryStatus: "not_sent",
    ready: 1,
    total: 2,
    legacy: false,
    hasTestCaseDeliverable: true,
  });
  assert.equal(partialLocal.mode, "dispatch_only");
  assert.equal(partialLocal.showDispatchCta, true);
  assert.match(partialLocal.deliverablesLede, /1 dari 2 dokumen siap diunduh/u);
  assert.doesNotMatch(partialLocal.deliverablesLede, /workbook lokal/u);

  const freshWithTestCase = resolveJobDeliveryGuidance({
    deliveryStatus: "not_sent",
    ready: 0,
    total: 1,
    legacy: false,
    hasTestCaseDeliverable: true,
  });
  assert.equal(freshWithTestCase.mode, "dispatch_only");
  assert.equal(freshWithTestCase.showDispatchCta, true);
  assert.match(freshWithTestCase.deliverablesLede, /menunggu dikirim ke agent QA/u);
  assert.doesNotMatch(freshWithTestCase.deliverablesLede, /workbook lokal/u);

  const freshNonTestCase = resolveJobDeliveryGuidance({
    deliveryStatus: "not_sent",
    ready: 0,
    total: 1,
    legacy: false,
    hasTestCaseDeliverable: false,
  });
  assert.equal(freshNonTestCase.mode, "dispatch_only");
  assert.equal(freshNonTestCase.showDispatchCta, true);

  const dispatched = resolveJobDeliveryGuidance({
    deliveryStatus: "accepted",
    ready: 1,
    total: 1,
    legacy: false,
    hasTestCaseDeliverable: true,
  });
  assert.equal(dispatched.mode, "none");
  assert.equal(dispatched.showDispatchCta, false);

  const jobDetailSrc = readFileSync("src/components/job-detail.tsx", "utf8");
  const wizardSrc = readFileSync("src/components/request-wizard.tsx", "utf8");
  const genPanelSrc = readFileSync("src/components/local-workbook-generator-panel.tsx", "utf8");
  assert.match(jobDetailSrc, /resolveJobDeliveryGuidance\(/u);
  assert.match(jobDetailSrc, /canDispatchFallback/u);
  assert.match(jobDetailSrc, /act\("dispatch"\)/u);
  assert.doesNotMatch(jobDetailSrc, /LocalWorkbookGeneratorPanel|Susun Workbook Lokal|Kirim ke QA \(opsional\)|Generator Workbook Lokal/u);
  assert.match(jobDetailSrc, /Minta Revisi/u);
  assert.match(jobDetailSrc, /Kirim Permintaan Revisi/u);
  assert.match(jobDetailSrc, /\/revision-requests/u);
  assert.match(jobDetailSrc, /hasPendingRevision/u);
  assert.doesNotMatch(
    jobDetailSrc,
    /Izin revisi agent|URL unggah revisi|Token unggah \(Bearer\)|\/revision-grants|Salin URL|Salin token/u,
  );
  assert.match(wizardSrc, /\/jobs\/\$\{encodeURIComponent\(jobId\)\}\/dispatch/u);
  assert.match(wizardSrc, /ScanImportHint/u);
  assert.doesNotMatch(wizardSrc, /requirementFileId|Generator Lokal|Dokumen Requirement Privat Opsional/u);
  assert.match(genPanelSrc, /await onGenerated\(\)/u);
});

test("komponen frontend bebas copy lama PDF/migrasi prarilis, bebas klaim runtime palsu, bebas console dan web storage", () => {
  const uiViewFiles = [
    "src/components/local-workbook-generator-panel.tsx",
    "src/components/request-wizard.tsx",
    "src/components/testing-workspace.tsx",
    "src/components/testing-run-detail.tsx",
    "src/app/page.tsx",
  ];
  for (const file of uiViewFiles) {
    const source = readFileSync(file, "utf8");
    assert.doesNotMatch(
      source,
      /REQUIREMENT_PDF_UNSUPPORTED|PDF ditolak generator|JOB_NOT_ACTIVE|qa_reserve_artifact/u,
      `${file} masih memuat keterangan lama`,
    );
    assert.doesNotMatch(
      source,
      /belum diterapkan|Supabase live|Aktif di workspace|sudah terverifikasi di runtime|sudah teruji end-to-end/iu,
      `${file} memuat klaim status migrasi prarilis yang usang atau klaim runtime tanpa pemeriksaan`,
    );
    assert.doesNotMatch(source, /\bconsole\.(?:log|warn|error|debug|info)/u, `${file} memakai console`);
  }
  for (const file of [
    "src/components/testing-generator-client.ts",
    "src/components/local-workbook-generator-panel.tsx",
  ]) {
    const source = readFileSync(file, "utf8");
    assert.doesNotMatch(source, /\bconsole\.(?:log|warn|error|debug|info)/u, `${file} memakai console`);
    assert.doesNotMatch(source, /\b(?:localStorage|sessionStorage|indexedDB)\b/u, `${file} memakai web storage`);
  }
});
