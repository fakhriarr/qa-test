import "./only";
import { createHash } from "node:crypto";
import type { SupabaseClient } from "@supabase/supabase-js";
import { assert, Fault } from "./errors";
import { TESTING_XLSX_MAX_BYTES } from "./testing-xlsx";

const BUCKET = "qa-testing-workbooks";
const MIME = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";
export const sourceWorkbookPath = (ownerId: string, sha256: string) => `${ownerId}/sources/${sha256}.xlsx`;
export const resultWorkbookPath = (ownerId: string, runId: string) => `${ownerId}/results/${runId}.xlsx`;

export async function readPrivateTestingWorkbook(client: SupabaseClient, path: string, sha256: string) {
  const { data, error } = await client.storage.from(BUCKET).download(path);
  if (error) {
    const missing = error.statusCode === "404" || error.status === 404;
    if (missing) return null;
    throw new Fault(503, "WORKBOOK_STORAGE_UNAVAILABLE", "Penyimpanan workbook privat belum tersedia.");
  }
  assert(data && data.size > 0 && data.size <= TESTING_XLSX_MAX_BYTES, 409, "SOURCE_CHANGED", "Ukuran workbook tersimpan tidak sesuai.");
  const bytes = Buffer.from(await data.arrayBuffer());
  assert(createHash("sha256").update(bytes).digest("hex") === sha256, 409, "SOURCE_CHANGED", "Checksum workbook tersimpan tidak sesuai.");
  return bytes;
}

export async function storePrivateTestingWorkbook(client: SupabaseClient, path: string, bytes: Buffer, sha256: string) {
  const { error } = await client.storage.from(BUCKET).upload(path, new Uint8Array(bytes), {
    contentType: MIME,
    upsert: false,
  });
  if (!error) return false;
  // A concurrent retry or a lost response can leave the object in place.
  if (await readPrivateTestingWorkbook(client, path, sha256)) return true;
  throw new Fault(503, "WORKBOOK_STORAGE_UNAVAILABLE", "Workbook belum dapat disimpan.");
}

export function privateWorkbookResponse(bytes: Buffer, fileName: string) {
  return new Response(new Uint8Array(bytes), {
    headers: {
      "Cache-Control": "private, no-store",
      "Content-Type": MIME,
      "Content-Disposition": `attachment; filename="${fileName}"`,
      "Content-Length": String(bytes.length),
      "X-Content-Type-Options": "nosniff",
    },
  });
}
