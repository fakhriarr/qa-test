import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  PROPOSED_BACKEND_CONTRACTS,
  REQUIREMENT_FILE_MAX_BYTES,
  buildRealSparklinePoints,
  formatSharePercent,
  isUnsupportedXlsxUpload,
  validateRequirementFile,
} from "../src/components/dashboard-metrics";

test("buildRealSparklinePoints menghasilkan garis datar nol saat data kosong (tanpa angka fiktif)", () => {
  const result = buildRealSparklinePoints([]);
  assert.equal(result.hasData, false);
  assert.deepEqual(result.counts, [0, 0, 0, 0, 0, 0, 0]);
  assert.equal(result.points.split(" ").length, 7);
  assert.equal(result.areaPath, "");
});

test("buildRealSparklinePoints memetakan timestamp nyata secara deterministik ke bucket", () => {
  const result = buildRealSparklinePoints([
    "2026-11-25T10:00:00.000Z",
    "2026-11-28T10:00:00.000Z",
    "2026-12-01T10:00:00.000Z",
    "2026-12-01T10:00:00.000Z",
    null,
    "invalid-date",
  ]);
  assert.equal(result.hasData, true);
  assert.equal(result.counts.reduce((sum, count) => sum + count, 0), 4);
  assert.equal(result.counts[0], 1);
  assert.equal(result.counts[6], 2);
  assert.match(result.linePath, /^M 0 15\.0 C .*84\.0 4\.0$/);
  assert.equal(result.areaPath, `${result.linePath} L 84 30 H 0 Z`);
});

test("formatSharePercent menangani total nol dan persentase bulat", () => {
  assert.equal(formatSharePercent(0, 0), "0%");
  assert.equal(formatSharePercent(0, 5), "0%");
  assert.equal(formatSharePercent(1, 4), "25%");
  assert.equal(formatSharePercent(3, 3), "100%");
});

test("validateRequirementFile hanya menerima PDF/DOCX nonkosong hingga 3 MiB", () => {
  const okPdf = validateRequirementFile({ name: "PRD-v1.pdf", size: 2048, type: "application/pdf" });
  assert.equal(okPdf.ok, true);
  if (okPdf.ok) assert.equal(okPdf.extension, ".pdf");

  const okDocx = validateRequirementFile({
    name: "Spec-Flow.DOCX",
    size: 4096,
    type: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  });
  assert.equal(okDocx.ok, true);
  if (okDocx.ok) assert.equal(okDocx.extension, ".docx");

  assert.equal(validateRequirementFile({ name: "notes.txt", size: 120, type: "text/plain" }).ok, false);
  assert.equal(validateRequirementFile({ name: "cases.xlsx", size: 120, type: "application/octet-stream" }).ok, false);
  assert.equal(validateRequirementFile({ name: "empty.pdf", size: 0, type: "application/pdf" }).ok, false);
  assert.equal(
    validateRequirementFile({ name: "huge.pdf", size: REQUIREMENT_FILE_MAX_BYTES + 1, type: "application/pdf" }).ok,
    false,
  );
});

test("isUnsupportedXlsxUpload mengenali file Excel untuk pesan keterbatasan backend", () => {
  assert.equal(isUnsupportedXlsxUpload("test-cases.xlsx"), true);
  assert.equal(isUnsupportedXlsxUpload("LEGACY.XLS"), true);
  assert.equal(isUnsupportedXlsxUpload("test-cases.csv"), false);
});

test("kontrak backend usulan mencatat privasi tanpa AI eksternal dan pembaruan versi baru", () => {
  assert.match(PROPOSED_BACKEND_CONTRACTS.requirementUpload.privacyRule, /never be sent to external AI/i);
  assert.deepEqual(PROPOSED_BACKEND_CONTRACTS.automationWorkbookUpdate.phase1Actions, [
    "read_page",
    "assert_text",
    "click_button",
  ]);
  assert.match(PROPOSED_BACKEND_CONTRACTS.automationWorkbookUpdate.outputRule, /never overwrite/i);
});

test("komponen dashboard baru bebas data contoh referensi dan bebas console log", () => {
  const files = [
    "src/app/page.tsx",
    "src/components/dashboard-shell.tsx",
    "src/components/dashboard-metrics.ts",
    "src/components/icons.tsx",
    "src/components/ui.tsx",
    "src/components/request-wizard.tsx",
    "src/components/testing-workspace.tsx",
    "src/components/job-detail.tsx",
    "src/components/testing-run-detail.tsx",
    "src/components/bug-draft-detail.tsx",
  ];
  const forbiddenSampleCopy = /Gurescale Studio|Go Premium|30-day free trial|\$40,000|Project Alpha|Vimeo Rebrand|Illuminate/u;
  for (const file of files) {
    const source = readFileSync(file, "utf8");
    assert.doesNotMatch(source, forbiddenSampleCopy, `${file} memuat teks contoh dari gambar referensi`);
    assert.doesNotMatch(source, /\bconsole\.(?:log|warn|error|debug|info)/u, `${file} memakai console`);
  }
});
