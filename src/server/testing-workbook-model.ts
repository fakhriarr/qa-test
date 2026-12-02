import "./only";
import { createHash } from "node:crypto";

// This model consumes already safely decoded cells; it is not an XLSX parser.
export const WORKBOOK_COLUMNS = ["TC ID", "SECTION", "FEATURE", "TEST CASE", "TEST SCENARIO", "PRECONDITION", "TYPE", "STEPS", "EXPECTED RESULT", "ACTUAL RESULT", "STATUS", "NOTE SUGGEST", "FIGURE", "TEST DATE", "TESTER"] as const;
export type WorkbookSheet = { name: string; rows: string[][] };
export type WorkbookModel = { sheets: WorkbookSheet[] };
export type WorkbookCase = { key: string; sheet: string; row: number; tcId: string; title: string; steps: string; expected: string };
export type WorkbookPreview = { sourceHash: string; cases: WorkbookCase[] };
export type ExecutedWorkbookResult = { key: string; status: "passed" | "failed"; actual: string; evidence: string };

function invalid(message: string): never { throw new Error(message); }
function hash(source: WorkbookModel): string {
  return createHash("sha256").update(JSON.stringify(source), "utf8").digest("hex");
}

export function previewWorkbookModel(source: WorkbookModel): WorkbookPreview {
  if (!source || !Array.isArray(source.sheets) || !source.sheets.length || source.sheets.length > 10) invalid("Invalid workbook sheets");
  const names = new Set<string>();
  const cases: WorkbookCase[] = [];
  for (const sheet of source.sheets) {
    if (typeof sheet.name !== "string" || !sheet.name.trim() || sheet.name.length > 31 || names.has(sheet.name)) invalid("Invalid or duplicate sheet name");
    names.add(sheet.name);
    if (!Array.isArray(sheet.rows) || sheet.rows.length < 12 || sheet.rows.length > 5000) invalid("Invalid sheet size");
    for (const row of sheet.rows) {
      if (!Array.isArray(row) || row.length > 15 || row.some(cell => typeof cell !== "string" || cell.length > 10000)) invalid("Invalid or non-text cell");
    }
    const header = sheet.rows[11];
    if (!header || WORKBOOK_COLUMNS.some((column, i) => header[i]?.trim().toUpperCase() !== column)) invalid("Workbook header does not match template");
    const ids = new Set<string>();
    for (let i = 12; i < sheet.rows.length; i++) {
      const row = sheet.rows[i];
      const title = (row[3] ?? "").trim();
      // Template group rows repeat one label across all columns (merged cells); they are not cases.
      if (title && row.length === 15 && row.every(cell => cell === row[0])) continue;
      if (!title) {
        if ([4, 5, 6, 7, 8].some(column => (row[column] ?? "").trim())) invalid("Ambiguous case row");
        continue;
      }
      const steps = (row[7] ?? "").trim(), expected = (row[8] ?? "").trim();
      if (!steps || !expected) invalid("Case missing steps or expected result");
      const tcId = (row[0] ?? "").trim();
      if (tcId && ids.has(tcId)) invalid("Duplicate case ID within sheet");
      if (tcId) ids.add(tcId);
      const rowNumber = i + 1;
      const key = createHash("sha256").update(JSON.stringify([sheet.name, rowNumber, title]), "utf8").digest("hex");
      cases.push({ key, sheet: sheet.name, row: rowNumber, tcId, title, steps, expected });
      if (cases.length > 1000) invalid("Too many cases");
    }
  }
  return { sourceHash: hash(source), cases };
}

export function applyExecutedWorkbookResults(source: WorkbookModel, sourceHash: string, results: ExecutedWorkbookResult[]): WorkbookModel {
  const preview = previewWorkbookModel(source);
  if (preview.sourceHash !== sourceHash) invalid("Source workbook changed");
  if (!Array.isArray(results) || results.length > preview.cases.length) invalid("Invalid results");
  const byKey = new Map(preview.cases.map(item => [item.key, item]));
  const seen = new Set<string>();
  const copy: WorkbookModel = { sheets: source.sheets.map(sheet => ({ name: sheet.name, rows: sheet.rows.map(row => [...row]) })) };
  for (const result of results) {
    const item = byKey.get(result.key);
    if (!item || seen.has(result.key) || !["passed", "failed"].includes(result.status) ||
        typeof result.actual !== "string" || !result.actual.trim() || result.actual.length > 10000 ||
        typeof result.evidence !== "string" || !result.evidence.trim() || result.evidence.length > 10000) invalid("Invalid or unproven execution result");
    seen.add(result.key);
    const row = copy.sheets.find(sheet => sheet.name === item.sheet)!.rows[item.row - 1];
    if ((row[9] ?? "").trim() || (row[10] ?? "").trim()) invalid("Existing result requires a separate policy");
    while (row.length < 15) row.push("");
    row[9] = result.actual;
    row[10] = result.status === "passed" ? "Pass" : "Fail";
  }
  return copy;
}
