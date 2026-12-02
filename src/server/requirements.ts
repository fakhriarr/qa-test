import "./only";
import { createHash, randomUUID } from "node:crypto";
import type { SupabaseClient } from "@supabase/supabase-js";
import { boundedBytes } from "./boundary";
import { assert, Fault } from "./errors";

// Stored as inert private files; no document parsing or provider dispatch occurs here.
export const REQUIREMENT_MAX_BYTES = 3 * 1024 * 1024;
const MIME = {
  pdf: "application/pdf",
  docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
} as const;

export async function uploadPrivateRequirement(request: Request, client: SupabaseClient, ownerId: string) {
  const contentType = request.headers.get("content-type") ?? "";
  assert(/^multipart\/form-data\s*;/i.test(contentType), 415, "MULTIPART_REQUIRED", "Gunakan multipart/form-data.");
  const raw = await boundedBytes(request, REQUIREMENT_MAX_BYTES + 65536);
  const form = await new Response(new Uint8Array(raw), { headers: { "Content-Type": contentType } }).formData()
    .catch(() => { throw new Fault(400, "INVALID_MULTIPART", "Form multipart tidak valid."); });
  const fields = [...form.keys()];
  assert(fields.length === 1 && fields[0] === "file", 400, "INVALID_MULTIPART", "Kirim satu field file.");
  const file = form.get("file");
  assert(file instanceof File, 400, "INVALID_MULTIPART", "File requirement diperlukan.");
  const name = file.name;
  assert(name.length > 0 && name.length <= 120 && !/[\/\\\u0000-\u001f\u007f]/u.test(name), 400, "INVALID_FILE", "Nama file tidak valid.");
  const extension = name.toLowerCase().endsWith(".pdf") ? "pdf" : name.toLowerCase().endsWith(".docx") ? "docx" : null;
  assert(extension, 400, "INVALID_FILE", "Hanya PDF atau DOCX didukung.");
  assert(file.type === MIME[extension], 400, "INVALID_FILE", "Tipe file tidak sesuai ekstensi.");
  assert(file.size > 0 && file.size <= REQUIREMENT_MAX_BYTES, 413, "FILE_TOO_LARGE", "Ukuran file maksimal 3 MiB.");
  const bytes = Buffer.from(await file.arrayBuffer());
  const signature = extension === "pdf" ? bytes.subarray(0, 5).equals(Buffer.from("%PDF-"))
    : bytes.subarray(0, 4).equals(Buffer.from([0x50, 0x4b, 0x03, 0x04]));
  assert(signature, 400, "INVALID_FILE", "Tanda awal file tidak sesuai ekstensi.");
  const fileId = randomUUID();
  const path = `${ownerId}/${fileId}.${extension}`;
  const { error } = await client.storage.from("qa-requirements").upload(path, new Uint8Array(bytes), {
    contentType: MIME[extension], upsert: false,
  });
  if (error) throw new Fault(503, "REQUIREMENT_UPLOAD_FAILED", "Requirement belum dapat disimpan.");
  return { fileId, fileName: name, sizeBytes: bytes.length, sha256: createHash("sha256").update(bytes).digest("hex"), processingStatus: "not_processed" as const };
}
