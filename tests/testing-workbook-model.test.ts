import { test } from "node:test";
import assert from "node:assert/strict";
import { WORKBOOK_COLUMNS, applyExecutedWorkbookResults, previewWorkbookModel, type WorkbookModel } from "../src/server/testing-workbook-model";

function model(): WorkbookModel {
  return { sheets: [{ name: "Staging", rows: [
    ...Array.from({ length: 11 }, () => [] as string[]), [...WORKBOOK_COLUMNS],
    ["", "Beranda"],
    ["", "Beranda", "Konten", "Judul terlihat", "Verifikasi judul", "Halaman terbuka", "Positive", "Buka halaman", "Judul tersedia"],
  ] }] };
}

test("case tanpa ID dipetakan terpisah dan sumber tidak diubah", () => {
  const source = model(); const before = JSON.stringify(source);
  const preview = previewWorkbookModel(source);
  assert.equal(preview.cases.length, 1);
  assert.equal(preview.cases[0].tcId, "");
  assert.equal(preview.cases[0].row, 14);
  const result = applyExecutedWorkbookResults(source, preview.sourceHash, [{ key: preview.cases[0].key, status: "passed", actual: "Judul ditemukan", evidence: "evidence-1" }]);
  assert.equal(JSON.stringify(source), before);
  assert.equal(result.sheets[0].rows[13][0], "");
  assert.equal(result.sheets[0].rows[13][9], "Judul ditemukan");
  assert.equal(result.sheets[0].rows[13][10], "Pass");
});

test("menolak sumber berubah, hasil tanpa bukti dan hasil yang menimpa", () => {
  const source = model(); const preview = previewWorkbookModel(source); const key = preview.cases[0].key;
  assert.throws(() => applyExecutedWorkbookResults(source, "0".repeat(64), []));
  assert.throws(() => applyExecutedWorkbookResults(source, preview.sourceHash, [{ key, status: "failed", actual: "Tidak terlihat", evidence: "" }]));
  source.sheets[0].rows[13][9] = "Hasil sebelumnya";
  assert.throws(() => applyExecutedWorkbookResults(source, previewWorkbookModel(source).sourceHash, [{ key, status: "failed", actual: "Tidak terlihat", evidence: "evidence-2" }]));
});

test("membedakan case dengan judul sama melalui sheet dan baris", () => {
  const source = model(); source.sheets[0].rows.push([...source.sheets[0].rows[13]]);
  const preview = previewWorkbookModel(source);
  assert.equal(preview.cases.length, 2);
  assert.notEqual(preview.cases[0].key, preview.cases[1].key);
});
