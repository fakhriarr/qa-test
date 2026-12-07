"use client";

import { useState } from "react";
import { HttpError } from "@/components/api-client";
import type { HuntResult } from "@/components/bug-hunt-client";
import BugHuntWorkspace from "@/components/bug-hunt-workspace";
import { createBugHuntFixture, fixtureEnvironment } from "./bug-hunt-client";

async function buildFixtureWorkbook(result: HuntResult) {
  const ExcelJS = (await import("exceljs")).default;
  const workbook = new ExcelJS.Workbook();
  workbook.title = "Fixture lokal nonresmi";
  const sheet = workbook.addWorksheet("Bug Report");
  const columns = ["bugId", "targetId", "title", "steps", "actual", "expected", "evidence"] as const;
  sheet.addRow([...columns]);
  result.verifiedBugs.forEach(bug => sheet.addRow(columns.map(column => bug[column])));
  const bytes = new Uint8Array(await workbook.xlsx.writeBuffer());
  return new Blob([bytes], { type: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" });
}

export default function BugHuntPreview({ scenario }: { scenario?: string }) {
  const [client] = useState(() => createBugHuntFixture(
    scenario === "scan-error" || scenario === "zero" ? scenario : "partial",
    buildFixtureWorkbook,
    (status, code, message) => new HttpError(status, code, message),
  ));
  return <BugHuntWorkspace client={client} environments={[fixtureEnvironment]} fixture />;
}
