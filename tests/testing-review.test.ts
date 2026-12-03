import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import ExcelJS from "exceljs";
import { Fault } from "../src/server/errors";
import { reviewWorkbook, exportWorkbookReview } from "../src/server/testing-review";
import { WORKBOOK_COLUMNS } from "../src/server/testing-workbook-model";
import { previewXlsx } from "../src/server/testing-xlsx";

const secret = "fixture-signing-secret-for-review-only";
const owner = "owner-from-fixture";
const url = "https://review-fixture.example.org/entry/";
const html = `
<a href="/products"><strong>Produk</strong></a>
<label for="lookup">Cari katalog</label><input type="search" id="lookup">
<label>Nama lengkap<input required type="text"></label>
<section hidden><a href="/hidden">Rahasia</a></section>
<style>.x {color: red}</style><script>let x='<a href="/fake">Palsu</a>';</script>
<a href="https://another.example.org/">Eksternal</a>`;

async function fixture() {
  const workbook = new ExcelJS.Workbook();
  const sheet = workbook.addWorksheet("Source");
  sheet.getRow(12).values = [...WORKBOOK_COLUMNS];
  sheet.addRow(["", "Navigasi", "Produk", "Periksa navigasi Produk", "", "", "Functional", "Periksa tautan Produk", "Tautan terlihat"]);
  return { fileName: "source.xlsx", identity: "upload:source.xlsx", bytes: Buffer.from(await workbook.xlsx.writeBuffer()) };
}

test("review melakukan satu fetch fixture dan mengusulkan fitur berlabel yang belum tercakup", async () => {
  const source = await fixture();
  const requested: string[] = [];
  const review = await reviewWorkbook(source, url, owner, secret, async (target) => {
    requested.push(target);
    return { html, url: new URL(target) };
  });
  assert.deepEqual(requested, [url]);
  assert.equal(review.agentExecuted, false);
  assert.equal(review.caseCount, 1);
  assert.deepEqual(review.proposals.map(p => p.kind), ["required_field", "search"]);
  assert.ok(review.proposals.every(p => p.evidence && p.reason && p.steps && p.expected));
});

test("review membatasi URL sebelum fetch dan melaporkan halaman tidak terbaca", async () => {
  const source = await fixture();
  const unavailable = async () => { throw new Fault(422, "DISCOVERY_UNAVAILABLE", "fixture"); };
  for (const denied of ["http://example.org", "https://example.org/?secret=1", "https://127.0.0.1/", "https://any@host.org", "https://example.org:8443/"]) {
    await assert.rejects(reviewWorkbook(source, denied, owner, secret, unavailable), { code: "REVIEW_TARGET_DENIED" });
  }
  const review = await reviewWorkbook(source, url, owner, secret, unavailable);
  assert.equal(review.status, "page_unreadable");
  assert.equal(review.reviewToken, null);
  assert.deepEqual(review.proposals, []);
});

test("ekspor hanya persetujuan yang sah dan mempertahankan sumber serta status kosong", async () => {
  const source = await fixture();
  const review = await reviewWorkbook(source, url, owner, secret, async () => ({ html, url: new URL(url) }));
  assert.ok(review.reviewToken);
  const input = { reviewToken: review.reviewToken, approvedIds: [review.proposals[0].id] };
  await assert.rejects(exportWorkbookReview(source, input, "another-owner", secret), { code: "REVIEW_OWNER_MISMATCH" });
  await assert.rejects(exportWorkbookReview({ ...source, bytes: Buffer.from("different") }, input, owner, secret), { code: "REVIEW_SOURCE_CHANGED" });
  await assert.rejects(exportWorkbookReview(source, { ...input, approvedIds: ["0".repeat(24)] }, owner, secret), { code: "INVALID_REVIEW_APPROVAL" });
  await assert.rejects(exportWorkbookReview(source, { ...input, reviewToken: "forged.signature" }, owner, secret), { code: "INVALID_REVIEW_TOKEN" });
  const output = await exportWorkbookReview(source, input, owner, secret);
  const preview = await previewXlsx(output);
  assert.deepEqual(preview.cases.map(row => row.title), ["Periksa navigasi Produk", review.proposals[0].title]);
  assert.equal(createHash("sha256").update(source.bytes).digest("hex"), review.fileSha256);
  const workbook = new ExcelJS.Workbook();
  await workbook.xlsx.load(new Uint8Array(output).buffer);
  const row = workbook.getWorksheet("Review Draft")!.getRow(13);
  for (const column of [1, 10, 11, 14, 15]) assert.ok(!row.getCell(column).value);
});
