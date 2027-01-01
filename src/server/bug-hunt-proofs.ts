import "./only";
import { createHmac, randomBytes, randomUUID } from "node:crypto";
import type { SupabaseClient } from "@supabase/supabase-js";
import { z } from "zod";
import {
  BUG_HUNT_PROOF_MAX_BYTES, BUG_HUNT_PROOF_MAX_PER_RUN,
  type BugHuntProofDeleteFailureCode, type BugHuntProofDeleteResult, type BugHuntProofList,
  type BugHuntProofMimeType, type BugHuntProofUpload,
} from "../contracts/bug-hunt-proofs";
import { createPublicClient } from "./auth";
import { boundedBytes, trustedHost } from "./boundary";
import {
  bugHuntCallbackToken, bugHuntReportToken, bugHuntStorageCapability, requireBugHuntToken,
} from "./bug-hunt-webhook";
import { bugHuntSha } from "./bug-hunt-xlsx";
import { readBugHuntProofKey, readBugHuntWebhookConfig, readConfig, type AppConfig } from "./config";
import { assert, Fault } from "./errors";

const bucket = "qa-bug-hunt-proofs";
const shaPattern = /^[0-9a-f]{64}$/;
export const bugHuntProofId = /^[A-Za-z0-9_-]{42}[AEIMQUYcgkosw048]$/;
const uuid = z.uuid();
const storageUnavailable = () => new Fault(503, "PROOF_STORAGE_UNAVAILABLE", "Layanan gambar bukti belum tersedia.");
const unauthorized = () => new Fault(401, "UNAUTHORIZED_CALLBACK", "Autentikasi callback tidak valid.");
const notReady = () => new Fault(409, "PROOF_NOT_READY", "Kirim hasil terverifikasi sebelum mengunggah bukti.");
const notFound = () => new Fault(404, "NOT_FOUND", "Run tidak tersedia.");

const conflicts: Readonly<Record<string, string>> = {
  PROOF_NOT_READY: "Kirim hasil terverifikasi sebelum mengunggah bukti.",
  PROOF_CONFLICT: "Bug ini sudah memakai gambar yang berbeda.",
  PROOF_LIMIT_REACHED: "Batas 500 gambar bukti per run sudah tercapai.",
  PROOF_DELETING: "Gambar bukti sedang dihapus.",
};

function proofFault(error: { code: string; message: string }) {
  if (error.code === "PT401") return unauthorized();
  if (error.code === "PT404") return notFound();
  if (error.code === "PT409" && Object.hasOwn(conflicts, error.message)) {
    return new Fault(409, error.message, conflicts[error.message]);
  }
  if (error.code === "PT422" && error.message === "INVALID_PROOF_ID") {
    return new Fault(422, error.message, "ID gambar bukti tidak valid.");
  }
  return storageUnavailable();
}

export class BugHuntProofDeleteFault extends Fault {
  constructor(public details: BugHuntProofDeleteResult) {
    super(503, "PROOF_DELETE_FAILED", "Penghapusan gambar bukti belum terkonfirmasi.");
  }
}

function capability(key: Buffer, operation: "read" | "delete", id: string) {
  return createHmac("sha256", key).update(`qa-bug-hunt:proof:${operation}:v1:${id}`).digest("hex");
}

function proofUrl(config: AppConfig, id: string) {
  return `${config.origin}/proof/${id}`;
}

function detectImage(bytes: Buffer): BugHuntProofMimeType | null {
  if (bytes.length >= 33 && bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])) &&
    bytes.readUInt32BE(8) === 13 && bytes.toString("latin1", 12, 16) === "IHDR") return "image/png";
  const marker = bytes[3];
  if (bytes.length >= 6 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff &&
    ((marker >= 0xc0 && marker <= 0xcf && marker !== 0xc8) ||
      (marker >= 0xe0 && marker <= 0xef) || marker === 0xdb || marker === 0xdd || marker === 0xfe) &&
    bytes.readUInt16BE(4) >= 2 && bytes.readUInt16BE(4) <= bytes.length - 4) return "image/jpeg";
  if (bytes.length >= 20 && bytes.toString("latin1", 0, 4) === "RIFF" &&
    bytes.readUInt32LE(4) === bytes.length - 8 && bytes.toString("latin1", 8, 12) === "WEBP") {
    const minimum = { "VP8 ": 10, VP8L: 5, VP8X: 10 }[bytes.toString("latin1", 12, 16)];
    const chunkLength = bytes.readUInt32LE(16);
    if (minimum && chunkLength >= minimum && 20 + chunkLength + (chunkLength % 2) <= bytes.length) return "image/webp";
  }
  return null;
}

const extension = { "image/png": /\.png$/i, "image/jpeg": /\.jpe?g$/i, "image/webp": /\.webp$/i };

async function proofBody(request: Request) {
  const contentType = request.headers.get("content-type") ?? "";
  const invalidForm = () => new Fault(422, "INVALID_MULTIPART", "Kirim satu file dan satu sha256 dalam multipart/form-data.");
  if (!/^multipart\/form-data\s*;/i.test(contentType)) throw invalidForm();
  const raw = await boundedBytes(request, BUG_HUNT_PROOF_MAX_BYTES + 65_536);
  const form = await new Response(new Uint8Array(raw), { headers: { "Content-Type": contentType } }).formData()
    .catch(() => { throw invalidForm(); });
  const file = form.get("file"), sha = form.get("sha256");
  if ([...form].length !== 2 || !(file instanceof File) || typeof sha !== "string" || !shaPattern.test(sha)) throw invalidForm();
  assert(file.size <= BUG_HUNT_PROOF_MAX_BYTES, 413, "BODY_TOO_LARGE", "Gambar melebihi 2 MiB.");
  const bytes = Buffer.from(await file.arrayBuffer());
  const mime = detectImage(bytes);
  assert(mime && file.type === mime && extension[mime].test(file.name), 422, "INVALID_PROOF_IMAGE",
    "Gunakan gambar PNG, JPEG, atau WebP dengan format file yang sesuai.");
  assert(bugHuntSha(bytes) === sha, 422, "HASH_MISMATCH", "SHA-256 file tidak cocok.");
  return { bytes, mime, sha };
}

type ProofObject = { objectName: string; mimeType: BugHuntProofMimeType; sizeBytes: number; sha256: string };
type ReservedProof = { publicId: string; objectName: string; ready: boolean };
type DeleteTarget = { publicId: string; bugId: string; objectName: string; hadObject: boolean };

async function downloadProof(client: SupabaseClient, objectName: string): Promise<Buffer | null> {
  const result = await client.storage.from(bucket).download(objectName).asStream();
  if (result.error || !result.data) return null;
  return boundedBytes(new Response(result.data), BUG_HUNT_PROOF_MAX_BYTES);
}

async function storeProof(client: SupabaseClient, config: AppConfig, key: Buffer, machineCap: string, runId: string, bugId: string,
  input: Awaited<ReturnType<typeof proofBody>>): Promise<BugHuntProofUpload> {
  const identity = { p_run_id: runId, p_bug_id: bugId };
  const deleteHash = bugHuntSha(Buffer.from(capability(key, "delete", runId)));
  let row: ReservedProof | undefined;
  for (let attempt = 0; attempt < 3; attempt++) {
    const candidate = randomBytes(32).toString("base64url");
    const reserved = await client.rpc("qa_bug_hunt_reserve_proof", {
      ...identity, p_candidate_public_id: candidate, p_mime: input.mime, p_size: input.bytes.length,
      p_sha: input.sha, p_read_cap_hash: bugHuntSha(Buffer.from(capability(key, "read", candidate))),
      p_delete_cap_hash: deleteHash,
    });
    if (reserved.error?.code === "PT409" && reserved.error.message === "PROOF_ID_COLLISION") continue;
    if (reserved.error) throw proofFault(reserved.error);
    row = reserved.data;
    break;
  }
  if (!row) throw storageUnavailable();
  const { publicId, objectName, ready } = row;
  const proof = { bugId, publicUrl: proofUrl(config, publicId), sha256: input.sha, sizeBytes: input.bytes.length };
  if (ready) return { proof, replay: true };

  const storageClient = createPublicClient(config, { "x-qa-proof-id": publicId, "x-qa-storage-capability": machineCap });
  const storage = storageClient.storage.from(bucket);
  // Claim is a no-op on installations with the Storage trigger. Otherwise it permits a single
  // upstream writer for this generation, so a delayed write cannot follow a confirmed removal.
  const parameters = { ...identity, p_public_id: publicId, p_sha: input.sha };
  const claimed = await client.rpc("qa_bug_hunt_claim_proof_upload", parameters);
  if (claimed.error) throw proofFault(claimed.error);
  const upload = claimed.data === true && await storage.upload(objectName, new Uint8Array(input.bytes),
    { contentType: input.mime, upsert: false, cacheControl: "0" }).catch(() => null);
  if (!upload || upload.error) {
    const recovered = await downloadProof(storageClient, objectName);
    if (!recovered || recovered.length !== input.bytes.length || bugHuntSha(recovered) !== input.sha) {
      throw storageUnavailable();
    }
  }
  const finished = await client.rpc("qa_bug_hunt_finish_proof", parameters);
  if (finished.error) throw proofFault(finished.error);
  return { proof, replay: finished.data?.replay === true };
}

export async function handleBugHuntProofUpload(request: Request): Promise<Response> {
  const headers = { "Cache-Control": "no-store" };
  try {
    const config = readConfig();
    trustedHost(request, config.origin);
    assert(!request.headers.has("origin") && !request.headers.has("cookie"), 403, "MACHINE_REQUEST_REQUIRED",
      "Gunakan callback mesin tanpa cookie dan Origin.");
    const url = new URL(request.url);
    assert(!url.search, 400, "INVALID_REQUEST", "Parameter query tidak didukung.");
    const match = url.pathname.match(/^\/api\/v1\/callbacks\/bug-hunt\/runs\/([^/]+)\/proofs\/([^/]+)$/);
    assert(match, 404, "NOT_FOUND", "Endpoint tidak ditemukan.");
    const supplied = request.headers.get("authorization")?.match(/^Bearer ([0-9a-f]{64})$/)?.[1];
    if (!supplied || !uuid.safeParse(match[1]).success) throw unauthorized();
    const runId = match[1].toLowerCase();
    const webhook = readBugHuntWebhookConfig();
    const machineCap = bugHuntStorageCapability(webhook.callbackKeyMaterial, runId);
    const client = createPublicClient(config, { "x-qa-storage-capability": machineCap });
    const context = await client.rpc("qa_bug_hunt_upload_context", { p_run_id: runId });
    if (context.error) throw proofFault(context.error);
    if (!context.data?.snapshotId) throw unauthorized();
    const callback = bugHuntCallbackToken(webhook.callbackKeyMaterial, runId, context.data.snapshotId);
    requireBugHuntToken(supplied, bugHuntReportToken(callback, runId));
    if (!["report_pending", "ready"].includes(context.data.status) || !Number.isInteger(context.data.verifiedBugCount)) {
      throw notReady();
    }
    let bugId = "";
    try { bugId = decodeURIComponent(match[2]); } catch { /* Invalid percent encoding. */ }
    assert(/^[A-Za-z0-9-]{1,64}$/.test(bugId), 422, "INVALID_PROOF_ID", "ID bug tidak valid.");
    const input = await proofBody(request);
    return Response.json(await storeProof(client, config, readBugHuntProofKey(), machineCap, runId, bugId, input), { headers });
  } catch (error) {
    const fault = error instanceof Fault ? error : storageUnavailable();
    return Response.json({ error: { code: fault.code, message: fault.message, requestId: randomUUID() } },
      { status: fault.status, headers });
  }
}

const publicHeaders = {
  "Content-Disposition": "inline",
  "X-Content-Type-Options": "nosniff",
  "Content-Security-Policy": "default-src 'none'; sandbox",
  "X-Robots-Tag": "noindex, nofollow",
  "Referrer-Policy": "no-referrer",
  "Cache-Control": "no-store",
};

export async function handlePublicBugHuntProof(request: Request): Promise<Response> {
  const head = request.method === "HEAD";
  const respond = (status: number, body: string | Uint8Array<ArrayBuffer>, mime = "text/plain; charset=utf-8") =>
    new Response(head ? null : body, { status, headers: { ...publicHeaders, "Content-Type": mime } });
  const missing = () => respond(404, "Not found\n");
  const unavailable = () => respond(503, "Service unavailable\n");
  try {
    const path = new URL(request.url).pathname;
    const publicId = path.match(/^\/proof\/([^/]+)$/)?.[1];
    if (!publicId || !bugHuntProofId.test(publicId)) return missing();
    const config = readConfig();
    const client = createPublicClient(config, {
      "x-qa-proof-id": publicId, "x-qa-proof-read-capability": capability(readBugHuntProofKey(), "read", publicId),
    });
    const resolve = async (): Promise<ProofObject | null> => {
      const result = await client.rpc("qa_bug_hunt_resolve_proof", { p_public_id: publicId });
      if (result.error) throw storageUnavailable();
      return result.data;
    };
    const proof = await resolve();
    if (!proof) return missing();
    const bytes = await downloadProof(client, proof.objectName);
    if (!bytes) return await resolve() ? unavailable() : missing();
    if (bytes.length !== proof.sizeBytes || bugHuntSha(bytes) !== proof.sha256) return unavailable();
    return respond(200, new Uint8Array(bytes), proof.mimeType);
  } catch {
    return unavailable();
  }
}

export async function listBugHuntProofs(client: SupabaseClient, config: AppConfig, runId: string): Promise<BugHuntProofList> {
  const listed = await client.rpc("qa_bug_hunt_list_proofs", { p_run_id: runId });
  if (listed.error) throw proofFault(listed.error);
  const rows = listed.data as Omit<BugHuntProofList["proofs"][number], "publicUrl">[];
  return { proofs: rows.map(row => ({ ...row,
    createdAt: new Date(row.createdAt).toISOString(),
    readyAt: row.readyAt && new Date(row.readyAt).toISOString(),
    publicUrl: row.state === "ready" ? proofUrl(config, row.publicId) : null,
  })) };
}

export async function deleteBugHuntProofs(config: AppConfig, accessToken: string, runId: string, publicId: string | null) {
  const deadline = Date.now() + 30_000;
  const client = createPublicClient(config, {
    Authorization: `Bearer ${accessToken}`,
    "x-qa-proof-delete-run": runId,
    "x-qa-proof-delete-capability": capability(readBugHuntProofKey(), "delete", runId),
  });
  const begun = await client.rpc("qa_bug_hunt_begin_proof_delete", { p_run_id: runId, p_public_id: publicId });
  if (begun.error) throw proofFault(begun.error);
  const targets = (begun.data as DeleteTarget[]).slice(0, BUG_HUNT_PROOF_MAX_PER_RUN);
  const confirmed = new Set(targets.filter(target => !target.hadObject).map(target => target.publicId));
  const pending = targets.filter(target => target.hadObject);
  const failures = new Map<string, BugHuntProofDeleteFailureCode>();
  const storage = client.storage.from(bucket);

  async function removeBatch(batch: DeleteTarget[]) {
    if (!batch.length) return;
    if (Date.now() + 16_000 > deadline) {
      batch.forEach(row => failures.set(row.publicId, "PROOF_DELETE_NOT_ATTEMPTED"));
      return;
    }
    const removed = await storage.remove(batch.map(row => row.objectName)).catch(() => null);
    if (!removed || removed.error) {
      batch.forEach(row => failures.set(row.publicId, "PROOF_DELETE_FAILED"));
      return;
    }
    const names = new Set(removed.data.map(row => row.name));
    for (const row of batch) {
      if (names.has(row.objectName)) confirmed.add(row.publicId);
      else failures.set(row.publicId, "PROOF_DELETE_UNCONFIRMED");
    }
  }

  for (let start = 0; start < pending.length; start += 100) {
    await Promise.all([removeBatch(pending.slice(start, start + 50)), removeBatch(pending.slice(start + 50, start + 100))]);
  }
  const deleted = new Set<string>();
  if (confirmed.size) {
    const finish = () => client.rpc("qa_bug_hunt_finish_proof_delete",
      { p_run_id: runId, p_public_ids: [...confirmed] });
    const first = await finish();
    const finished = first.error && Date.now() + 8_000 <= deadline ? await finish() : first;
    if (!finished.error) for (const id of finished.data as string[]) if (confirmed.has(id)) deleted.add(id);
    // A previous finalization may have committed before its response was lost. The owner
    // snapshot can confirm absence for IDs whose Storage removal we already confirmed.
    if (first.error && deleted.size < confirmed.size && Date.now() + 8_000 <= deadline) {
      const current = await client.rpc("qa_bug_hunt_list_proofs", { p_run_id: runId });
      if (!current.error) {
        const remaining = new Set((current.data as { publicId: string }[]).map(row => row.publicId));
        for (const id of confirmed) if (!remaining.has(id)) deleted.add(id);
      }
    }
  }
  const result: BugHuntProofDeleteResult = { deletedCount: deleted.size, failed: targets
    .filter(row => !deleted.has(row.publicId))
    .map(({ publicId, bugId }) => ({ publicId, bugId, code: failures.get(publicId) ?? "PROOF_DELETE_FAILED" })) };
  if (result.failed.length && !result.deletedCount) throw new BugHuntProofDeleteFault(result);
  return result;
}
