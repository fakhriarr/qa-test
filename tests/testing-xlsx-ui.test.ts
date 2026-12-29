import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { apiRequest, HttpError } from "../src/components/api-client";
import {
  TESTING_XLSX_MAX_BYTES,
  buildExportRunXlsxRequest,
  buildUploadedXlsxPreviewForm,
  buildUploadedXlsxRunForm,
  buildWorkbookJobVersionPreviewRequest,
  buildWorkbookUploadPreviewForm,
  explainXlsxError,
  exportRunXlsxDownloadPath,
  exportedXlsxFileName,
  isLegacyXlsFileName,
  isXlsxFileName,
  isXlsxRunEligibleForExport,
  resolveRunnerPreviewDisplay,
  uploadedXlsxSourceDownloadPath,
} from "../src/components/testing-xlsx-client";

const JOB_ID = "11111111-1111-4111-8111-111111111111";
const DEL_ID = "22222222-2222-4222-8222-222222222222";
const VER_ID = "33333333-3333-4333-8333-333333333333";
const RUN_ID = "44444444-4444-4444-8444-444444444444";

test("isXlsxFileName dan isLegacyXlsFileName membedakan .xlsx, .xls, dan .csv", () => {
  assert.equal(isXlsxFileName("Template_TestCase.XLSX"), true);
  assert.equal(isXlsxFileName("cases.csv"), false);
  assert.equal(isLegacyXlsFileName("old.xls"), true);
  assert.equal(isLegacyXlsFileName("cases.xlsx"), false);
  assert.equal(TESTING_XLSX_MAX_BYTES, 3 * 1024 * 1024);
});

test("buildWorkbookJobVersionPreviewRequest mengirim tepat 4 field strict tanpa environmentId", () => {
  const req = buildWorkbookJobVersionPreviewRequest({
    jobId: JOB_ID,
    deliverableId: DEL_ID,
    versionId: VER_ID,
  });
  assert.equal(req.path, "/testing/workbooks/preview");
  assert.equal(req.method, "POST");
  const parsed = JSON.parse(req.body) as Record<string, unknown>;
  assert.deepEqual(Object.keys(parsed).sort(), ["deliverableId", "jobId", "sourceKind", "versionId"]);
  assert.equal(parsed.sourceKind, "job_version");
});

test("buildWorkbookUploadPreviewForm hanya mengirim satu field file", () => {
  const file = new File([new Uint8Array([80, 75, 3, 4])], "cases.xlsx", {
    type: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  });
  const form = buildWorkbookUploadPreviewForm(file);
  assert.deepEqual([...form.keys()], ["file"]);
  const attached = form.get("file");
  assert.ok(attached instanceof File);
  assert.equal(attached.name, "cases.xlsx");
});

test("buildExportRunXlsxRequest tidak mengirim body dan apiRequest memakai prefix /api/v1 tepat sekali", async () => {
  const req = buildExportRunXlsxRequest(RUN_ID);
  assert.equal(req.path, `/testing/runs/${RUN_ID}/export.xlsx`);
  assert.equal(req.method, "POST");
  assert.equal("body" in req, false);

  const originalFetch = globalThis.fetch;
  const calls: Array<{ url: string; method?: string; hasBody: boolean }> = [];
  globalThis.fetch = async (input, init) => {
    calls.push({ url: String(input), method: init?.method, hasBody: init?.body !== undefined && init?.body !== null });
    return new Response(JSON.stringify({ version: { versionNumber: 2 }, replay: false }), {
      status: 201,
      headers: { "Content-Type": "application/json" },
    });
  };
  try {
    const previewReq = buildWorkbookJobVersionPreviewRequest({ jobId: JOB_ID, deliverableId: DEL_ID, versionId: VER_ID });
    await apiRequest(previewReq.path, { method: previewReq.method, headers: previewReq.headers, body: previewReq.body });
    await apiRequest(req.path, { method: req.method });

    assert.deepEqual(calls, [
      { url: "/api/v1/testing/workbooks/preview", method: "POST", hasBody: true },
      { url: `/api/v1/testing/runs/${RUN_ID}/export.xlsx`, method: "POST", hasBody: false },
    ]);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("isXlsxRunEligibleForExport mendukung unggahan XLSX privat dan versi dashboard dengan identitas lengkap", () => {
  assert.equal(isXlsxRunEligibleForExport({
    sourceKind: "uploaded_xlsx",
    fileName: "cases.xlsx",
    jobId: null,
    deliverableId: null,
    versionId: null,
  }), true);
  assert.equal(
    isXlsxRunEligibleForExport({
      sourceKind: "job_version",
      fileName: "cases.xlsx",
      jobId: JOB_ID,
      deliverableId: DEL_ID,
      versionId: VER_ID,
    }),
    true,
  );
  assert.equal(
    isXlsxRunEligibleForExport({
      sourceKind: "job_version",
      fileName: "cases.csv",
      jobId: JOB_ID,
      deliverableId: DEL_ID,
      versionId: VER_ID,
    }),
    false,
  );
  assert.equal(
    isXlsxRunEligibleForExport({
      sourceKind: "uploaded_csv",
      fileName: "cases.xlsx",
      jobId: null,
      deliverableId: null,
      versionId: null,
    }),
    false,
  );
});

test("exportRunXlsxDownloadPath menolak URL eksternal dan menormalkan nama file hasil", () => {
  assert.equal(
    exportRunXlsxDownloadPath(RUN_ID, `/api/v1/jobs/${JOB_ID}/deliverables/${DEL_ID}/versions/${VER_ID}`),
    `/api/v1/jobs/${JOB_ID}/deliverables/${DEL_ID}/versions/${VER_ID}`,
  );
  assert.equal(
    exportRunXlsxDownloadPath(RUN_ID, "https://evil.example/file.xlsx"),
    `/api/v1/testing/runs/${RUN_ID}/export.xlsx`,
  );
  assert.equal(
    exportRunXlsxDownloadPath(RUN_ID, "//evil.example/file.xlsx"),
    `/api/v1/testing/runs/${RUN_ID}/export.xlsx`,
  );
  assert.equal(exportedXlsxFileName("Test Case.xlsx", RUN_ID), `Test_Case_tested_${RUN_ID.slice(0, 8)}.xlsx`);
});

test("explainXlsxError memetakan kode error kontrak XLSX secara jujur", () => {
  const cases: Array<[number, string, RegExp]> = [
    [400, "INVALID_WORKBOOK", /15 kolom/u],
    [409, "RUN_NOT_COMPLETED", /belum selesai/u],
    [409, "NO_EXECUTED_RESULTS", /Lulus atau Gagal/u],
    [409, "SOURCE_CHANGED", /Hash workbook sumber/u],
    [409, "XLSX_SOURCE_UNAVAILABLE", /unggahan atau versi dashboard Test Case \.xlsx/u],
    [409, "CSV_SOURCE_UNAVAILABLE", /ekspor CSV tidak tersedia/u],
    [503, "WORKBOOK_STORAGE_UNAVAILABLE", /015_uploaded_testing_workbooks\.sql/u],
    [422, "XLSX_RESULT_REJECTED", /ACTUAL RESULT\/STATUS/u],
    [404, "RESULT_VERSION_NOT_FOUND", /Simpan versi hasil XLSX/u],
    [413, "BODY_TOO_LARGE", /3 MiB/u],
  ];
  for (const [status, code, pattern] of cases) {
    const msg = explainXlsxError(new HttpError(status, code, "server message"), "fallback");
    assert.match(msg, pattern, `Pesan untuk ${code} tidak sesuai`);
  }
});

test("builder form dan path uploaded_xlsx sesuai kontrak migrasi 015", () => {
  const file = new File([new Uint8Array([80, 75, 3, 4])], "uploaded_cases.xlsx", {
    type: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  });
  const previewForm = buildUploadedXlsxPreviewForm(file, "synthetic_fixture");
  assert.deepEqual([...previewForm.keys()], ["file", "environmentId"]);
  assert.equal(previewForm.get("environmentId"), "synthetic_fixture");

  const runForm = buildUploadedXlsxRunForm(file, "synthetic_fixture", "  cek unggahan  ");
  assert.deepEqual([...runForm.keys()], ["file", "environmentId", "note"]);
  assert.equal(runForm.get("note"), "cek unggahan");

  const runFormNoNote = buildUploadedXlsxRunForm(file, "synthetic_fixture", "   ");
  assert.deepEqual([...runFormNoNote.keys()], ["file", "environmentId"]);

  assert.equal(
    uploadedXlsxSourceDownloadPath(RUN_ID),
    `/api/v1/testing/runs/${RUN_ID}/source.xlsx`,
  );
});

test("resolveRunnerPreviewDisplay tidak membocorkan nama/ukuran versi dashboard saat preview unggahan XLSX/CSV", () => {
  const prevDashboardXlsx = { fileName: "dashboard-v1.xlsx", sizeBytes: 7499 };

  const uploadedXlsx = resolveRunnerPreviewDisplay(
    { sourceKind: "uploaded_xlsx", fileName: "porto-synthetic.xlsx", sizeBytes: 6912 },
    prevDashboardXlsx,
  );
  assert.deepEqual(uploadedXlsx, {
    isXlsx: true,
    fileName: "porto-synthetic.xlsx",
    sizeBytes: 6912,
  });

  const uploadedCsv = resolveRunnerPreviewDisplay(
    { sourceKind: "uploaded_csv", fileName: "sample.csv", sizeBytes: 512 },
    prevDashboardXlsx,
  );
  assert.deepEqual(uploadedCsv, {
    isXlsx: false,
    fileName: "sample.csv",
    sizeBytes: 512,
  });

  const dashboardXlsx = resolveRunnerPreviewDisplay(
    { sourceKind: "job_version", fileName: "dashboard-v1.csv", sizeBytes: 420 },
    prevDashboardXlsx,
  );
  assert.deepEqual(dashboardXlsx, {
    isXlsx: true,
    fileName: "dashboard-v1.xlsx",
    sizeBytes: 7499,
  });

  const dashboardCsv = resolveRunnerPreviewDisplay(
    { sourceKind: "job_version", fileName: "legacy-v1.csv", sizeBytes: 880 },
    { fileName: "legacy-v1.csv", sizeBytes: 880 },
  );
  assert.deepEqual(dashboardCsv, {
    isXlsx: false,
    fileName: "legacy-v1.csv",
    sizeBytes: 880,
  });
});

test("UI selaras dengan kontrak uploaded_xlsx, bebas copy basi, serta menjaga aksesibilitas dan responsivitas", () => {
  const pageSrc = readFileSync("src/app/page.tsx", "utf8");
  const workspaceSrc = readFileSync("src/components/testing-workspace.tsx", "utf8");
  const detailSrc = readFileSync("src/components/testing-run-detail.tsx", "utf8");
  const cssSrc = readFileSync("src/app/globals.css", "utf8");

  assert.doesNotMatch(pageSrc, /Belum siap:\s*Run unggahan XLSX/u);
  assert.doesNotMatch(pageSrc, /belum diterapkan|Aktif di workspace/iu);
  assert.doesNotMatch(workspaceSrc, /Gunakan \.xlsx untuk pratinjau struktur workbook, atau \.csv untuk unggah & jalankan/u);
  assert.doesNotMatch(workspaceSrc, /belum diterapkan|Supabase live/iu);
  assert.match(workspaceSrc, /resolveRunnerPreviewDisplay\(/u);
  assert.match(workspaceSrc, /sourceKind === "job_version" && selectedExisting/u);
  assert.match(workspaceSrc, /sourceKind !== "job_version" && selectedFile/u);
  assert.doesNotMatch(detailSrc, /belum diterapkan|migrasi 015/iu);
  assert.match(detailSrc, /exportedXlsx\.version\.jobId\s*&&/u);
  assert.match(detailSrc, /run\.sourceKind === "uploaded_xlsx"/u);
  // Filters expose their state through the shared SegmentedControl (a labelled radiogroup)
  const segmentedSrc = readFileSync("src/components/affect/segmented-control.tsx", "utf8");
  assert.match(segmentedSrc, /"radiogroup"/u);
  assert.match(segmentedSrc, /aria-checked=/u);
  assert.match(detailSrc, /<SegmentedControl[^>]*aria-label="Filter status case"/u);
  assert.match(pageSrc, /<SegmentedControl[^>]*aria-label="Filter alur"/u);
  assert.match(cssSrc, /\.upload-dropzone:focus-within/u);
  assert.match(cssSrc, /@media \(prefers-reduced-motion: reduce\)/u);
  assert.match(cssSrc, /@media \(max-width: 1024px\)/u);
  assert.match(cssSrc, /@media \(max-width: 768px\)/u);
  assert.match(cssSrc, /visibility:\s*hidden;/u);
});

test("modul klien XLSX bebas console dan web storage", () => {
  const source = readFileSync("src/components/testing-xlsx-client.ts", "utf8");
  assert.doesNotMatch(source, /\bconsole\.(?:log|warn|error|debug|info)/u);
  assert.doesNotMatch(source, /\b(?:localStorage|sessionStorage|indexedDB)\b/u);
});
