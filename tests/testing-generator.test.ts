import { test } from "node:test";
import assert from "node:assert/strict";
import { deflateRawSync } from "node:zlib";
import { draftRows, renderWorkbook } from "../src/server/testing-generator";
import { extractDocxStatements, extractPdfStatements } from "../src/server/requirement-text";

const details = { targetUrl: "https://example.org/", scopeUrls: ["https://example.org/", "https://example.org/about"], acceptanceCriteria: ["Menu About mengarah ke halaman About"],
  suggestions: "Fokus pada navigasi", prohibitions: "checkout", deliverables: ["test_case"], environment: "staging", accessRequiresLogin: false, accessNotes: "" } as never;

test("draftRows hanya memakai input, tanpa hasil, dan menghormati larangan", () => {
  const { rows, excluded } = draftRows(details, ["Pengguna dapat melihat checkout", "Footer menampilkan kontak"]);
  assert.ok(rows.length >= 5);
  assert.equal(excluded, 1);
  assert.ok(rows.every(r => !/checkout/i.test(r.title)));
});

function zip(name: string, data: Buffer): Buffer {
  const body = deflateRawSync(data), n = Buffer.from(name);
  const lh = Buffer.alloc(30); lh.writeUInt32LE(0x04034b50, 0); lh.writeUInt16LE(8, 8); lh.writeUInt32LE(body.length, 18); lh.writeUInt32LE(data.length, 22); lh.writeUInt16LE(n.length, 26);
  const ch = Buffer.alloc(46); ch.writeUInt32LE(0x02014b50, 0); ch.writeUInt16LE(8, 10); ch.writeUInt32LE(body.length, 20); ch.writeUInt32LE(data.length, 24); ch.writeUInt16LE(n.length, 28);
  const local = Buffer.concat([lh, n, body]), central = Buffer.concat([ch, n]);
  const eocd = Buffer.alloc(22); eocd.writeUInt32LE(0x06054b50, 0); eocd.writeUInt16LE(1, 8); eocd.writeUInt16LE(1, 10); eocd.writeUInt32LE(central.length, 12); eocd.writeUInt32LE(local.length, 16);
  return Buffer.concat([local, central, eocd]);
}
test("ekstraksi DOCX lokal dan penolakan DOCTYPE", () => {
  const xml = (s: string) => Buffer.from(`<w:document><w:body><w:p><w:r><w:t>${s}</w:t></w:r></w:p></w:body></w:document>`);
  assert.deepEqual(extractDocxStatements(zip("word/document.xml", xml("Pengguna dapat login &amp; logout"))), ["Pengguna dapat login & logout"]);
  assert.throws(() => extractDocxStatements(zip("word/document.xml", Buffer.from("<!DOCTYPE x><w:p/>"))));
});

function pdf(lines: string[]): Buffer {
  const escape = (value: string) => value.replace(/([\\()])/g, "\\$1");
  const stream = `BT /F1 12 Tf 72 720 Td 14 TL ${lines.map(line => `(${escape(line)}) Tj T*`).join(" ")} ET`;
  const objects = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
    "<< /Type /Page /Parent 2 0 R /Resources << /Font << /F1 4 0 R >> >> /MediaBox [0 0 612 792] /Contents 5 0 R >>",
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
    `<< /Length ${Buffer.byteLength(stream)} >>\nstream\n${stream}\nendstream`,
  ];
  const chunks = [Buffer.from("%PDF-1.4\n")];
  const offsets = [0];
  let offset = chunks[0].length;
  objects.forEach((object, index) => {
    const chunk = Buffer.from(`${index + 1} 0 obj\n${object}\nendobj\n`);
    chunks.push(chunk);
    offsets.push(offset);
    offset += chunk.length;
  });
  const xref = offset;
  chunks.push(Buffer.from(`xref\n0 ${objects.length + 1}\n0000000000 65535 f \n${offsets.slice(1).map(value => `${String(value).padStart(10, "0")} 00000 n \n`).join("")}trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`));
  return Buffer.concat(chunks);
}

test("PDF diekstrak lokal tanpa fetch dan input tidak valid ditolak", async (t) => {
  let fetches = 0;
  t.mock.method(globalThis, "fetch", async () => { fetches++; throw new Error("unexpected network"); });
  assert.deepEqual(
    await extractPdfStatements(pdf(["Pengguna dapat login dengan akun aktif", "Footer menampilkan kontak"])),
    ["Pengguna dapat login dengan akun aktif", "Footer menampilkan kontak"],
  );
  assert.equal(fetches, 0);
  await assert.rejects(extractPdfStatements(Buffer.from("%PDF-not-a-document")), { code: "REQUIREMENT_UNREADABLE" });
  await assert.rejects(extractPdfStatements(Buffer.alloc(3 * 1024 * 1024 + 1)), { code: "REQUIREMENT_UNREADABLE" });
});

test("workbook yang sama byte-identik agar retry reservasi dapat dilanjutkan", async () => {
  const { rows } = draftRows(details, ["Footer menampilkan kontak"]);
  const first = await renderWorkbook("dashboard", "Synthetic", rows, "2026-11-27T03:00:00.000Z");
  const second = await renderWorkbook("dashboard", "Synthetic", rows, "2026-11-27T03:00:00.000Z");
  assert.equal(first.equals(second), true);
});
