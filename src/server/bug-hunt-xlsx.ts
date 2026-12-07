import "./only";
import { createHash } from "node:crypto";
import ExcelJS from "exceljs";
import { BUG_HUNT_FIXTURE_COLUMNS, BUG_HUNT_FIXTURE, type BugHuntBug } from "../contracts/bug-hunt";
import { BUG_HUNT_COLUMNS, BUG_HUNT_PRIORITIES, BUG_HUNT_DEV_STATUSES, BUG_HUNT_TEST_STATUSES } from "../contracts/bug-hunt";
import { checkXlsxArchive } from "./testing-xlsx";

const sheetName = "Bug Report (fixture)";
const fixtureEntries = new Set([
  "[Content_Types].xml", "_rels/", "_rels/.rels", "docProps/", "docProps/app.xml", "docProps/core.xml",
  "xl/", "xl/workbook.xml", "xl/_rels/", "xl/_rels/workbook.xml.rels", "xl/worksheets/", "xl/worksheets/sheet1.xml",
  "xl/sharedStrings.xml", "xl/styles.xml", "xl/theme/", "xl/theme/theme1.xml",
]);

function allowFixtureEntry(name: string, data: Buffer): boolean {
  if (!fixtureEntries.has(name)) return false;
  if (name === "[Content_Types].xml") return !/macroEnabled|macroSheet/ui.test(data.toString("utf8"));
  if (name === "xl/workbook.xml" || name === "xl/worksheets/sheet1.xml") {
    return !/<(?:[\w.-]+:)?(?:definedName|formula1|formula2|hyperlink|oleObject|control|extLst)(?:[\s/>])/ui
      .test(data.toString("utf8"));
  }
  return true;
}
export const bugHuntSha = (bytes: Buffer | string) => createHash("sha256").update(bytes).digest("hex");

export async function makeFixtureReport(bugs: BugHuntBug[]): Promise<Buffer> {
  const workbook = new ExcelJS.Workbook();
  const sheet = workbook.addWorksheet(sheetName);
  sheet.addRow([BUG_HUNT_FIXTURE.templateLabel]);
  sheet.addRow([...BUG_HUNT_FIXTURE_COLUMNS]);
  for (const bug of bugs) sheet.addRow(BUG_HUNT_FIXTURE_COLUMNS.map(column => bug[column]));
  return Buffer.from(await workbook.xlsx.writeBuffer());
}

export async function validateFixtureReport(bytes: Buffer, bugs: BugHuntBug[]): Promise<void> {
  checkXlsxArchive(bytes, allowFixtureEntry);
  const workbook = new ExcelJS.Workbook();
  await workbook.xlsx.load(bytes as unknown as Parameters<typeof workbook.xlsx.load>[0]);
  const [sheet] = workbook.worksheets;
  if (workbook.worksheets.length !== 1 || sheet.name !== sheetName ||
      sheet.state !== "visible" || sheet.rowCount !== bugs.length + 2 ||
      sheet.columnCount !== BUG_HUNT_FIXTURE_COLUMNS.length ||
      sheet.getCell("A1").value !== BUG_HUNT_FIXTURE.templateLabel ||
      BUG_HUNT_FIXTURE_COLUMNS.some((name, i) => sheet.getCell(2, i + 1).value !== name)) {
    throw new Error("Struktur template fixture tidak sesuai.");
  }
  for (let col = 2; col <= BUG_HUNT_FIXTURE_COLUMNS.length; col++) {
    if (sheet.getCell(1, col).value !== null) throw new Error("Label template tidak sesuai.");
  }
  const remaining = new Map(bugs.map(bug => [bug.bugId, bug]));
  for (let row = 3; row <= sheet.rowCount; row++) {
    const bugId = sheet.getCell(row, 1).value;
    const bug = typeof bugId === "string" ? remaining.get(bugId) : undefined;
    if (!bug || BUG_HUNT_FIXTURE_COLUMNS.some((column, i) => {
      const value = sheet.getCell(row, i + 1).value;
      return typeof value !== "string" || !value.trim() || value !== bug[column];
    })) throw new Error("Baris laporan tidak cocok dengan hasil fixture.");
    remaining.delete(bug.bugId);
  }
  if (remaining.size) throw new Error("Baris laporan belum lengkap.");
}

// Production outputs must use canonical headers, even when the historical example has malformed A1 cells.
export async function validateBugHuntReportXlsx(bytes: Buffer, verifiedBugCount: number): Promise<{ verifiedBugCount: number }> {
  if (!Number.isInteger(verifiedBugCount) || verifiedBugCount < 0 || verifiedBugCount > 500) throw new Error("Invalid verified bug count");
  checkXlsxArchive(bytes, undefined, { allowWorksheetExternalHyperlinks: true });
  const workbook = new ExcelJS.Workbook();
  await workbook.xlsx.load(bytes as unknown as Parameters<typeof workbook.xlsx.load>[0]);
  if (!workbook.worksheets.length || workbook.worksheets.length > 10 || !workbook.worksheets.some(s => s.state === "visible")) {
    throw new Error("Invalid report sheets");
  }
  let count = 0;
  for (const sheet of workbook.worksheets) {
    if (sheet.state !== "visible" || sheet.rowCount > 1000 || sheet.columnCount > 12) throw new Error("Invalid report dimensions");
    const read = (row: number, col: number): string => {
      const cell = sheet.getCell(row, col), value = cell.value;
      if (value === null || value === undefined) return "";
      if (typeof value === "string") return value.trim();
      if (typeof value === "object" && "richText" in value) return value.richText.map(part => part.text).join("").trim();
      if (typeof value === "object" && "hyperlink" in value && col === 6) {
        const link = new URL(value.hyperlink);
        if (!/^https?:\/\//i.test(value.hyperlink) || link.username || link.password || /[\\\s]/.test(value.hyperlink)) throw new Error("Unsafe attachment");
        return String(value.text).trim();
      }
      throw new Error("Unsupported report cell");
    };
    const merges = sheet.model.merges ?? [];
    if (merges.some(range => !/^A([2-9]|[1-9]\d+):L\1$/.test(range))) throw new Error("Unsupported report merge");
    if (BUG_HUNT_COLUMNS.some((header, i) => read(1, i + 1) !== header)) throw new Error("Invalid 12-column report header");
    for (let row = 2; row <= sheet.rowCount; row++) {
      if (merges.includes(`A${row}:L${row}`)) continue;
      const values = BUG_HUNT_COLUMNS.map((_, col) => read(row, col + 1));
      if (values.every(value => !value)) continue;
      if ([0, 1, 2, 3, 10].some(col => !values[col]) ||
        !BUG_HUNT_PRIORITIES.some(v => v === values[6]) || !BUG_HUNT_DEV_STATUSES.some(v => v === values[7]) ||
        !BUG_HUNT_TEST_STATUSES.some(v => v === values[9])) throw new Error("Invalid report row");
      if (++count > 500) throw new Error("Too many report bugs");
    }
  }
  if (count !== verifiedBugCount) throw new Error("Report count differs from verifiedBugCount");
  return { verifiedBugCount: count };
}
