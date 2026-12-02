import { test } from "node:test";
import assert from "node:assert/strict";
import ExcelJS from "exceljs";
import { WORKBOOK_COLUMNS } from "../src/server/testing-workbook-model";
import { previewXlsx, renderXlsxResults } from "../src/server/testing-xlsx";
import { validArtifact } from "../src/server/artifact-format";

async function fixture(): Promise<Buffer> {
  const wb = new ExcelJS.Workbook(); const sheet = wb.addWorksheet("Staging");
  WORKBOOK_COLUMNS.forEach((value, i) => { sheet.getCell(12, i + 1).value = value; });
  sheet.getCell(13, 2).value = "Beranda";
  for (const [column, value] of [[4, "Judul terlihat"], [8, "Buka halaman"], [9, "Judul tersedia"]] as const) sheet.getCell(14, column).value = value;
  return Buffer.from(await wb.xlsx.writeBuffer());
}
test("preview dan hasil XLSX mempertahankan sumber dan TC ID kosong", async () => {
  const source = await fixture(); const snapshot = Buffer.from(source);
  assert.equal(validArtifact("test_case", "cases.xlsx", source), true);
  assert.equal(validArtifact("test_case", "cases.csv", Buffer.from("id,expected\n1,ok\n")), true);
  const preview = await previewXlsx(source);
  assert.equal(preview.cases.length, 1);
  assert.equal(preview.cases[0].tcId, "");
  const results = [{ key: preview.cases[0].key, status: "passed" as const, actual: "Judul tersedia", evidence: "run-evidence" }];
  const finishedAt = new Date("2026-11-30T06:00:00.000Z");
  const output = await renderXlsxResults(source, preview.fileHash, results, finishedAt);
  const retry = await renderXlsxResults(source, preview.fileHash, results, finishedAt);
  assert.equal(retry.sha256, output.sha256);
  assert.deepEqual(retry.bytes, output.bytes);
  assert.deepEqual(source, snapshot);
  const wb = new ExcelJS.Workbook(); await wb.xlsx.load(output.bytes as unknown as Parameters<typeof wb.xlsx.load>[0]);
  assert.equal(wb.getWorksheet("Staging")!.getCell(14, 1).value, null);
  assert.equal(wb.getWorksheet("Staging")!.getCell(14, 10).value, "Judul tersedia");
  assert.equal(wb.getWorksheet("Staging")!.getCell(14, 11).value, "Pass");
  assert.notEqual(output.sha256, output.sourceSha256);
});
test("menolak file invalid dan source hash yang berubah", async () => {
  await assert.rejects(previewXlsx(Buffer.from("not xlsx")));
  await assert.rejects(renderXlsxResults(await fixture(), "0".repeat(64), []));
});
import { workbookReferenceCsv } from "../src/server/testing-xlsx";
import { validateAndPreviewCsv } from "../src/server/testing-csv";
test("XLSX diproyeksikan ke CSV internal memakai key case, TC ID kosong tidak diisi", async () => {
  const source = await fixture(); const snapshot = Buffer.from(source);
  const preview = await previewXlsx(source);
  const { csvText } = await workbookReferenceCsv(source);
  assert.deepEqual(source, snapshot);
  const csv = validateAndPreviewCsv(csvText, "cases.csv", "job_version");
  assert.equal(csv.cases[0].caseKey, preview.cases[0].key);
  await assert.rejects(workbookReferenceCsv(Buffer.from("not xlsx")));
});
