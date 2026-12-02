import "./only";
import { createHash } from "node:crypto";
import type { SupabaseClient } from "@supabase/supabase-js";
import ExcelJS from "exceljs";
import { z } from "zod";
import { uuidSchema } from "../contracts";
import type { ValidatedSubmission } from "../contracts/requests";
import {
  artifactVersionDownloadPath, issueArtifactRevisionGrant, localArtifactKeyExists,
  uploadArtifactRevision, uploadLocalArtifact,
} from "./artifacts";
import { validArtifact } from "./artifact-format";
import type { AppConfig } from "./config";
import { databaseFault } from "./database-errors";
import { assert, Fault } from "./errors";
import { extractDocxStatements, extractPdfStatements } from "./requirement-text";
import { submittedRequest } from "./requests";
import { Store } from "./store";
import { previewXlsx, stableZipTimestamps } from "./testing-xlsx";
import { WORKBOOK_COLUMNS } from "./testing-workbook-model";

export const generateWorkbookSchema = z.strictObject({
  jobId: uuidSchema, deliverableId: uuidSchema,
  productType: z.enum(["dashboard", "landing_page"]),
  projectName: z.string().trim().max(120).optional(),
  requirementFileId: uuidSchema.optional(),
});
export type GenerateWorkbookInput = z.infer<typeof generateWorkbookSchema>;
type Row = { section: string; feature: string; title: string; scenario: string; precondition: string; steps: string; expected: string };
const clip = (v: string, n = 300) => (v.length > n ? v.slice(0, n - 1) + "…" : v);
const lines = (v: string) => v.split(/\r?\n|;/).map(s => s.trim()).filter(s => s.length >= 3);

// Deterministic, rule-based drafting from the owner's submitted request. No AI model, no network, no target access.
export function draftRows(details: ValidatedSubmission, statements: string[]) {
  const rows: Row[] = [];
  const pre = (url: string) => `Browser modern dan koneksi internet tersedia. Halaman: ${url}`;
  for (const raw of details.scopeUrls) {
    const url = new URL(raw);
    const label = url.pathname === "/" ? "beranda" : url.pathname.replace(/\/$/, "") + (url.hash || "");
    rows.push({ section: "Navigasi", feature: "Akses halaman", title: `Halaman ${label} dapat diakses`,
      scenario: `Memastikan halaman ${label} dapat dibuka dan menampilkan konten`, precondition: pre(raw),
      steps: `1. Buka ${raw}\n2. Tunggu halaman selesai dimuat`, expected: `Halaman ${label} terbuka tanpa pesan error dan konten utama tampil.` });
  }
  const fromText = (section: string, feature: string, prefix: string, items: string[]) => items.forEach(item => rows.push({
    section, feature, title: clip(`${prefix}: ${item}`, 120), scenario: clip(`Memastikan ${item}`),
    precondition: pre(details.targetUrl), steps: `1. Buka ${details.targetUrl}\n2. Periksa kondisi berikut: ${clip(item)}`, expected: clip(item),
  }));
  fromText("Acceptance Criteria", "Kriteria penerimaan", "Kriteria", details.acceptanceCriteria);
  fromText("Fokus Pengujian", "Fokus dari permintaan", "Fokus", lines(details.suggestions).slice(0, 10));
  fromText("Requirement", "Dokumen requirement", "Requirement", statements);
  const banned = lines(details.prohibitions).map(s => s.toLowerCase());
  const kept = rows.filter(r => !banned.some(term => `${r.title} ${r.scenario} ${r.steps} ${r.expected}`.toLowerCase().includes(term)));
  return { rows: kept.slice(0, 500), excluded: rows.length - kept.length, prohibitions: banned.length };
}

export async function renderWorkbook(productType: GenerateWorkbookInput["productType"], name: string, rows: Row[], createdAt: string) {
  const wb = new ExcelJS.Workbook();
  const created = new Date(createdAt);
  wb.created = created;
  wb.modified = created;
  const sheets = productType === "landing_page" ? ["Staging", "Production"] : ["Dashboard"];
  const now = created.toISOString();
  for (const sheetName of sheets) {
    const ws = wb.addWorksheet(sheetName);
    const meta: Array<[string, string | number]> = [["Project/Product Name", name], ["Output Product", productType === "landing_page" ? "Single Page Website" : "Back Office"],
      ["Version", "1.0"], ["URL Staging", ""], ["URL Production", ""], ["Test Date", ""], ["Created at", now], ["Last Update", now], ["PIC/Tester Name", ""], ["Total Test Case", rows.length]];
    meta.forEach(([k, v], i) => { ws.getCell(i + 1, 1).value = k; ws.getCell(i + 1, 3).value = ":"; ws.getCell(i + 1, 4).value = v; });
    WORKBOOK_COLUMNS.forEach((c, i) => { const cell = ws.getCell(12, i + 1); cell.value = c; cell.font = { bold: true }; });
    let r = 13, group = "";
    for (const row of rows) {
      if (row.section !== group) { group = row.section; ws.getCell(r++, 1).value = group.toUpperCase(); }
      // TC ID, ACTUAL RESULT, STATUS, TEST DATE and TESTER stay blank: no ID guessing, no results without execution.
      [["", 1], [row.section, 2], [row.feature, 3], [row.title, 4], [row.scenario, 5], [row.precondition, 6], ["Functional", 7], [row.steps, 8], [row.expected, 9]]
        .forEach(([v, c]) => { if (v) ws.getCell(r, c as number).value = v as string; });
      r++;
    }
    ws.columns.forEach((col, i) => { col.width = [4, 5, 6, 7, 8, 9].includes(i + 1) ? 40 : 18; });
  }
  return stableZipTimestamps(Buffer.from(await wb.xlsx.writeBuffer()), created);
}

const sha = (b: Buffer | string) => createHash("sha256").update(b).digest("hex");

async function loadRequirement(client: SupabaseClient, ownerId: string, fileId: string) {
  const store = client.storage.from("qa-requirements");
  const docx = await store.download(`${ownerId}/${fileId}.docx`);
  let format: "docx" | "pdf";
  let statements: string[];
  if (docx.data) {
    assert(docx.data.size <= 3 * 1024 * 1024, 413, "FILE_TOO_LARGE", "Requirement melebihi 3 MiB.");
    format = "docx";
    statements = extractDocxStatements(Buffer.from(await docx.data.arrayBuffer()));
  } else {
    const pdf = await store.download(`${ownerId}/${fileId}.pdf`);
    if (pdf.data) {
      assert(pdf.data.size <= 3 * 1024 * 1024, 413, "FILE_TOO_LARGE", "Requirement melebihi 3 MiB.");
      format = "pdf";
      statements = await extractPdfStatements(Buffer.from(await pdf.data.arrayBuffer()));
    } else {
      throw new Fault(404, "REQUIREMENT_NOT_FOUND", "File requirement tidak ditemukan.");
    }
  }
  assert(statements.length > 0, 422, "REQUIREMENT_UNREADABLE", "Dokumen requirement tidak memiliki teks yang dapat digunakan.");
  return { format, statements };
}

export async function generateWorkbookForJob(client: SupabaseClient, config: AppConfig, ownerId: string, key: string, input: GenerateWorkbookInput) {
  const job = await new Store(client).job(input.jobId); // RLS: owner only
  const details = await submittedRequest(client, input.jobId);
  assert(details, 409, "REQUEST_NOT_FOUND", "Data permintaan pekerjaan ini tidak tersedia.");
  const { data: item, error } = await client.from("qa_artifacts").select("execution_id,kind,ready_at")
    .eq("owner_id", ownerId).eq("job_id", input.jobId).eq("deliverable_id", input.deliverableId)
    .maybeSingle<{ execution_id: string; kind: string; ready_at: string | null }>();
  if (error) throw databaseFault(error);
  assert(item && item.kind === "test_case", 404, "ARTIFACT_NOT_FOUND", "Deliverable Test Case tidak ditemukan.");
  const fingerprint = sha(JSON.stringify({
    jobId: input.jobId,
    deliverableId: input.deliverableId,
    productType: input.productType,
    projectName: input.projectName ?? null,
    requirementFileId: input.requirementFileId ?? null,
  }));
  const localInitial = await localArtifactKeyExists(client, input.jobId, input.deliverableId, key, fingerprint);

  const note = `Generator privat rule-based ${key}`;
  const { data: prior, error: priorError } = await client.from("qa_artifact_versions").select("version_id,version_number,file_name,size_bytes,sha256")
    .eq("owner_id", ownerId).eq("job_id", input.jobId).eq("deliverable_id", input.deliverableId).eq("revision_note", note).not("ready_at", "is", null).limit(1).maybeSingle();
  if (priorError) throw databaseFault(priorError);
  if (prior) return { status: 200 as const, payload: { replay: true, mode: "new_version", version: { ...prior, downloadUrl: artifactVersionDownloadPath(input.jobId, input.deliverableId, prior.version_id) } } };

  const requirement = input.requirementFileId ? await loadRequirement(client, ownerId, input.requirementFileId) : null;
  const drafted = draftRows(details, requirement?.statements ?? []);
  assert(drafted.rows.length > 0, 422, "GENERATION_NO_CASES", "Tidak ada test case yang dapat disusun dari input dan larangan yang diberikan.");
  const projectName = input.projectName || new URL(details.targetUrl).hostname;
  const bytes = await renderWorkbook(input.productType, projectName, drafted.rows, job.createdAt);
  // Self-check before persisting: archive safety and re-parse through the same preview used by runs.
  const fileName = `Test Case ${input.jobId.slice(0, 8)} generated ${key.slice(0, 8)}.xlsx`;
  assert(validArtifact("test_case", fileName, bytes), 500, "GENERATED_WORKBOOK_INVALID", "Workbook hasil tidak lolos pemeriksaan internal.");
  const preview = await previewXlsx(bytes).catch(() => { throw new Fault(500, "GENERATED_WORKBOOK_INVALID", "Workbook hasil tidak lolos pemeriksaan internal."); });

  const form = new FormData();
  form.set("file", new File([new Uint8Array(bytes)], fileName, { type: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" }));
  form.set("sha256", sha(bytes));
  const generation = {
    engine: "rule_based_local", aiProvider: "none", productType: input.productType, caseCount: preview.cases.length,
    excludedByProhibitions: drafted.excluded, requirement: requirement ? { used: true, format: requirement.format, statements: requirement.statements.length } : { used: false },
    notes: ["Draf disusun berdasarkan aturan dari URL lingkup, kriteria, fokus, larangan dan requirement; bukan analisis AI dan perlu ditinjau manual.",
      "TC ID, ACTUAL RESULT, STATUS, TEST DATE dan TESTER kosong; tidak ada hasil pengujian."],
  };

  if (item.ready_at && !localInitial) {
    form.set("documentStatus", "draft");
    form.set("revisionNote", note);
    const { grant } = await issueArtifactRevisionGrant(client, config, input.jobId, input.deliverableId);
    const up = await uploadArtifactRevision(new Request(grant.uploadUrl, { method: "POST", headers: { authorization: `Bearer ${grant.uploadToken}` }, body: form }),
      config, input.jobId, grant.executionId, input.deliverableId);
    return { status: up.status, payload: { replay: up.payload.replay, mode: "new_version" as const, version: up.payload.version, generation } };
  }
  const up = await uploadLocalArtifact(client, input.jobId, input.deliverableId, key, fingerprint, fileName, bytes);
  return { status: (up.replay ? 200 : 201) as 200 | 201, payload: { replay: up.replay, mode: "initial_deliverable" as const, deliverable: up.deliverable, generation } };
}
