import "./only";
import type { ReviewProposal } from "../contracts/testing-review";
import { createHash } from "node:crypto";
import { inflateRawSync } from "node:zlib";
import ExcelJS from "exceljs";
import { timeStage } from "./server-timing";
import { WORKBOOK_COLUMNS, applyExecutedWorkbookResults, previewWorkbookModel, type ExecutedWorkbookResult, type WorkbookModel } from "./testing-workbook-model";

export const TESTING_XLSX_MAX_BYTES = 3 * 1024 * 1024;
const MAX_ARCHIVE = TESTING_XLSX_MAX_BYTES;
const MAX_EXPANDED = 16 * 1024 * 1024;
function reject(message: string): never { throw new Error(message); }
const sha = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");

function xmlAttribute(value: string) {
  return value.replace(/&([^;]+);/g, (_entity, code: string) => {
    const named: Record<string, string> = { amp: "&", quot: '"', apos: "'", lt: "<", gt: ">" };
    if (Object.hasOwn(named, code)) return named[code];
    const point = /^#x[0-9a-f]+$/i.test(code) ? parseInt(code.slice(2), 16) : /^#[0-9]+$/.test(code) ? Number(code.slice(1)) : 0;
    if (!point || point > 0x10ffff) reject("Invalid XML entity");
    return String.fromCodePoint(point);
  });
}
function checkRelationships(name: string, xml: string, allow: boolean) {
  for (const match of xml.matchAll(/<(?:[\w.-]+:)?Relationship(?=[\s/>])([^<>]*)\/?>/g)) {
    const attrs = new Map<string, string>();
    for (const attr of match[1].matchAll(/([\w:.-]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g)) {
      if (attrs.has(attr[1])) reject("Duplicate relationship attribute");
      attrs.set(attr[1], xmlAttribute(attr[2] ?? attr[3]));
    }
    const mode = attrs.get("TargetMode");
    if (!mode || mode === "Internal") {
      if (/^(?:[a-z][a-z0-9+.-]*:|\/\/)/i.test(attrs.get("Target") ?? "")) reject("Unsafe external target");
      continue;
    }
    if (mode !== "External" || !allow || !/^xl\/worksheets\/_rels\/sheet\d+\.xml\.rels$/.test(name) ||
      attrs.get("Type") !== "http://schemas.openxmlformats.org/officeDocument/2006/relationships/hyperlink") reject("Unsafe external relationship");
    const raw = attrs.get("Target") ?? "";
    let target: URL;
    try { target = new URL(raw); } catch { return reject("Unsafe hyperlink"); }
    if (!/^https?:\/\//i.test(raw) || !["https:", "http:"].includes(target.protocol) || target.username || target.password ||
      /[\\\s]/.test(raw)) reject("Unsafe hyperlink");
  }
}

// Verify bounded ZIP contents in memory. Never extract archive paths to disk.
export function checkBoundedArchive(bytes: Buffer, maxArchiveBytes: number,
  visit: (name: string, data: Buffer) => void): Set<string> {
  if (bytes.length < 22 || bytes.length > maxArchiveBytes) reject("Invalid ZIP size");
  let end = -1;
  for (let i = bytes.length - 22; i >= Math.max(0, bytes.length - 65557); i--) {
    if (bytes.readUInt32LE(i) === 0x06054b50 && i + 22 + bytes.readUInt16LE(i + 20) === bytes.length) { end = i; break; }
  }
  if (end < 0 || bytes.readUInt32LE(end + 4) !== 0) reject("Invalid ZIP directory");
  const count = bytes.readUInt16LE(end + 10), start = bytes.readUInt32LE(end + 16);
  if (!count || count > 256 || count !== bytes.readUInt16LE(end + 8) || start + bytes.readUInt32LE(end + 12) !== end) reject("Invalid ZIP directory");
  let cursor = start, total = 0;
  const names = new Set<string>(), ranges: Array<[number, number]> = [];
  for (let n = 0; n < count; n++) {
    if (cursor + 46 > end || bytes.readUInt32LE(cursor) !== 0x02014b50) reject("Invalid ZIP entry");
    const flags = bytes.readUInt16LE(cursor + 8), method = bytes.readUInt16LE(cursor + 10);
    const compressed = bytes.readUInt32LE(cursor + 20), expanded = bytes.readUInt32LE(cursor + 24);
    const nameLen = bytes.readUInt16LE(cursor + 28), extraLen = bytes.readUInt16LE(cursor + 30), commentLen = bytes.readUInt16LE(cursor + 32);
    const local = bytes.readUInt32LE(cursor + 42), next = cursor + 46 + nameLen + extraLen + commentLen;
    if (next > end || local + 30 > start || flags & 1 || ![0, 8].includes(method)) reject("Unsupported ZIP entry");
    const nameBytes = bytes.subarray(cursor + 46, cursor + 46 + nameLen);
    const name = nameBytes.toString("utf8");
    if (!Buffer.from(name, "utf8").equals(nameBytes) || !name || (/^(?:[a-z]:|\/)/i.test(name) || /[\u0000-\u001f\u007f]/u.test(name)) || name.includes("\\") || name.split("/").includes("..") || names.has(name)) reject("Unsafe ZIP path");
    const unixMode = bytes.readUInt32LE(cursor + 38) >>> 16;
    if ((unixMode & 0xf000) === 0xa000) reject("Unsupported symbolic link");
    names.add(name);
    if (bytes.readUInt32LE(local) !== 0x04034b50 || bytes.readUInt16LE(local + 6) !== flags || bytes.readUInt16LE(local + 8) !== method) reject("Invalid local ZIP entry");
    const localNameLen = bytes.readUInt16LE(local + 26), localExtra = bytes.readUInt16LE(local + 28);
    if (local + 30 + localNameLen + localExtra > start || !bytes.subarray(local + 30, local + 30 + localNameLen).equals(nameBytes)) reject("Invalid local ZIP name");
    const dataStart = local + 30 + localNameLen + localExtra, dataEnd = dataStart + compressed;
    if (dataEnd > start || expanded > MAX_EXPANDED || (total += expanded) > MAX_EXPANDED) reject("Expanded ZIP too large");
    if (ranges.some(([a, b]) => local < b && dataEnd > a)) reject("Overlapping ZIP entries");
    ranges.push([local, dataEnd]);
    let data: Buffer;
    try { data = method === 0 ? bytes.subarray(dataStart, dataEnd) : inflateRawSync(bytes.subarray(dataStart, dataEnd), { maxOutputLength: MAX_EXPANDED + 1 }); }
    catch { return reject("Invalid compressed entry"); }
    if (data.length !== expanded) reject("ZIP size mismatch");
    visit(name, data);
    cursor = next;
  }
  if (cursor !== end) reject("Invalid ZIP directory");
  return names;
}

// Validate before passing untrusted ZIP bytes to the workbook parser.
export function checkXlsxArchive(bytes: Buffer, allowEntry?: (name: string, data: Buffer) => boolean,
  options: { allowWorksheetExternalHyperlinks?: boolean; maxArchiveBytes?: number } = {}): void {
  const names = checkBoundedArchive(bytes, options.maxArchiveBytes ?? MAX_ARCHIVE, (name, data) => {
    if (/vbaProject|externalLinks|embeddings|connections\.xml|activeX|\.bin$/i.test(name) ||
      (options.allowWorksheetExternalHyperlinks && /^xl\/(?:media|drawings)\//i.test(name))) reject("Unsupported active workbook content");
    if (/\.(xml|rels)$/i.test(name)) {
      let xml: string;
      try { xml = new TextDecoder("utf-8", { fatal: true }).decode(data); } catch { return reject("Invalid XML encoding"); }
      if (xml.includes("\u0000") || /<!\s*(?:doctype|entity)|<(?:[\w.-]+:)?f(?:\s|\/|>)/i.test(xml)) reject("Unsafe workbook XML");
      if (/macroEnabled|macroSheet|<(?:[\w.-]+:)?(?:oleObject|control)(?:[\s/>])/i.test(xml)) reject("Unsupported active workbook content");
      if (options.allowWorksheetExternalHyperlinks) {
        if (/<(?:[\w.-]+:)?definedName(?:[\s/>])/i.test(xml)) reject("Unsupported defined formula");
        for (const formula of xml.matchAll(/<(?:[\w.-]+:)?formula[12](?:\s[^>]*)?>([\s\S]*?)<\/(?:[\w.-]+:)?formula[12]>/gi)) {
          if (!/^"[^"<>]*"$/.test(xmlAttribute(formula[1]))) reject("Unsupported validation formula");
        }
      }
      if (/\.rels$/i.test(name)) checkRelationships(name, xml, Boolean(options.allowWorksheetExternalHyperlinks));
    }
    if (allowEntry && !allowEntry(name, data)) reject("Unsupported workbook entry");
  });
  if (!names.has("[Content_Types].xml") || !names.has("xl/workbook.xml")) reject("Invalid XLSX structure");
}

async function readWorkbook(bytes: Buffer, maxArchiveBytes = MAX_ARCHIVE): Promise<{ workbook: ExcelJS.Workbook; model: WorkbookModel }> {
  checkXlsxArchive(bytes, undefined, { maxArchiveBytes });
  const workbook = new ExcelJS.Workbook();
  await workbook.xlsx.load(bytes as unknown as Parameters<typeof workbook.xlsx.load>[0]);
  if (workbook.worksheets.length < 1 || workbook.worksheets.length > 10) reject("Invalid sheet count");
  const model: WorkbookModel = { sheets: workbook.worksheets.map(sheet => {
    if (sheet.rowCount > 5000 || sheet.columnCount > 15) reject("Workbook dimensions exceed limit");
    const rows: string[][] = [];
    for (let row = 1; row <= Math.max(sheet.rowCount, 12); row++) {
      const cells: string[] = [];
      for (let col = 1; col <= 15; col++) {
        const value = sheet.getCell(row, col).value;
        if (value === null || value === undefined) cells.push("");
        else if (typeof value === "string") cells.push(value);
        else if (row < 13 && (typeof value === "number" || value instanceof Date)) cells.push(String(value));
        else reject("Unsupported workbook cell type");
      }
      rows.push(cells);
    }
    return { name: sheet.name, rows };
  }) };
  return { workbook, model };
}

export async function previewXlsx(bytes: Buffer) {
  return timeStage("parse", async () => {
    const { model } = await readWorkbook(bytes);
    return { fileHash: sha(bytes), ...previewWorkbookModel(model) };
  });
}

// Caller must independently verify owner, persisted source hash and trusted run evidence.
export async function renderXlsxResults(bytes: Buffer, expectedFileHash: string, results: ExecutedWorkbookResult[], stableDate?: Date) {
  if (sha(bytes) !== expectedFileHash) reject("Source file changed");
  const { workbook, model } = await readWorkbook(bytes);
  const preview = previewWorkbookModel(model);
  const updated = applyExecutedWorkbookResults(model, preview.sourceHash, results);
  for (const result of results) {
    const item = preview.cases.find(c => c.key === result.key)!;
    const sheet = workbook.getWorksheet(item.sheet)!;
    const row = updated.sheets.find(s => s.name === item.sheet)!.rows[item.row - 1];
    sheet.getCell(item.row, 10).value = row[9];
    sheet.getCell(item.row, 11).value = row[10];
  }
  if (stableDate) {
    workbook.created = stableDate;
    workbook.modified = stableDate;
  }
  const output = Buffer.from(await workbook.xlsx.writeBuffer());
  if (stableDate) stableZipTimestamps(output, stableDate);
  return { bytes: output, sha256: sha(output), sourceSha256: expectedFileHash };
}

export async function appendWorkbookReview(bytes: Buffer, proposals: ReviewProposal[]) {
  const { workbook, model } = await readWorkbook(bytes);
  if (!proposals.length || previewWorkbookModel(model).cases.length + proposals.length > 1000 ||
      workbook.worksheets.length >= 10) reject("Workbook has no capacity for the review sheet");
  const names = new Set(workbook.worksheets.map(sheet => sheet.name.toLowerCase()));
  let sheetName = "Review Draft";
  for (let index = 2; names.has(sheetName.toLowerCase()); index++) sheetName = `Review Draft ${index}`;
  const sheet = workbook.addWorksheet(sheetName);
  sheet.getRow(12).values = [...WORKBOOK_COLUMNS];
  for (const proposal of proposals) {
    const row = sheet.addRow([
      "", "Review", proposal.kind, proposal.title, proposal.title, "Halaman publik yang direview.",
      "Functional", proposal.steps, proposal.expected,
    ]);
    row.getCell(12).value = `${proposal.evidence} ${proposal.reason}`;
  }
  const result = Buffer.from(await workbook.xlsx.writeBuffer());
  checkXlsxArchive(result);
  return result;
}

const csvCell = (value: string) => `"${value.replace(/"/g, '""')}"`;

// Internal, never-exported projection so XLSX cases reuse the CSV translator and its click/mutation blocking.
// The case key (sheet+row+title hash) is used as the ID, so blank TC IDs are neither filled nor guessed.
export async function workbookReferenceCsv(bytes: Buffer, maxArchiveBytes = MAX_ARCHIVE): Promise<{ csvText: string; fileHash: string }> {
  return timeStage("parse", async () => {
    const { model } = await readWorkbook(bytes, maxArchiveBytes);
    const { cases } = previewWorkbookModel(model);
    if (!cases.length) reject("Workbook has no test cases");
    const lines = ["tc_id,title,steps,expected_result", ...cases.map(c => [c.key, c.title, c.steps, c.expected].map(csvCell).join(","))];
    return { csvText: lines.join("\r\n") + "\r\n", fileHash: sha(bytes) };
  });
}

// ExcelJS/JSZip otherwise stamps every entry with the current time, breaking byte-identical retries.
export function stableZipTimestamps(bytes: Buffer, date: Date) {
  const dosTime = (date.getUTCHours() << 11) | (date.getUTCMinutes() << 5) | Math.floor(date.getUTCSeconds() / 2);
  const dosDate = ((date.getUTCFullYear() - 1980) << 9) | ((date.getUTCMonth() + 1) << 5) | date.getUTCDate();
  let end = -1;
  for (let i = bytes.length - 22; i >= Math.max(0, bytes.length - 65557); i--) {
    if (bytes.readUInt32LE(i) === 0x06054b50 && i + 22 + bytes.readUInt16LE(i + 20) === bytes.length) { end = i; break; }
  }
  if (end < 0) reject("Invalid workbook ZIP");
  const count = bytes.readUInt16LE(end + 10);
  let cursor = bytes.readUInt32LE(end + 16);
  for (let n = 0; n < count; n++) {
    if (cursor + 46 > end || bytes.readUInt32LE(cursor) !== 0x02014b50) reject("Invalid workbook ZIP");
    const local = bytes.readUInt32LE(cursor + 42);
    if (local + 30 > cursor || bytes.readUInt32LE(local) !== 0x04034b50) reject("Invalid workbook ZIP");
    bytes.writeUInt16LE(dosTime, cursor + 12);
    bytes.writeUInt16LE(dosDate, cursor + 14);
    bytes.writeUInt16LE(dosTime, local + 10);
    bytes.writeUInt16LE(dosDate, local + 12);
    cursor += 46 + bytes.readUInt16LE(cursor + 28) + bytes.readUInt16LE(cursor + 30) + bytes.readUInt16LE(cursor + 32);
  }
  return bytes;
}
