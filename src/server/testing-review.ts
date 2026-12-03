import "./only";
import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import { isIP } from "node:net";
import type { SupabaseClient } from "@supabase/supabase-js";
import { z } from "zod";
import {
  reviewApproval, reviewTarget, reviewVersionSource,
  type ReviewProposal, type WorkbookReviewResponse,
} from "../contracts/testing-review";
import { readVerifiedArtifactVersionBytes } from "./artifacts";
import { body, boundedBytes, parse } from "./boundary";
import type { AppConfig } from "./config";
import { readPublicHtml } from "./discovery";
import { assert, Fault } from "./errors";
import { suggestWorkbookCoverage } from "./testing-review-observations";
import { appendWorkbookReview, previewXlsx, TESTING_XLSX_MAX_BYTES } from "./testing-xlsx";

const approvalSchema = z.strictObject(reviewApproval);
const reviewSchema = z.strictObject({ targetUrl: reviewTarget, authorized: z.literal(true) });
const versionReview = reviewSchema.extend(reviewVersionSource);
const versionExport = approvalSchema.extend(reviewVersionSource);
const lifetimeMs = 30 * 60 * 1000;
const mime = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";

type Source = { fileName: string; bytes: Buffer; identity: string };
type Context = { client: SupabaseClient; config: AppConfig; ownerId: string };
type Receipt = { ownerId: string; identity: string; sha256: string; expires: number; proposals: ReviewProposal[] };

function signingKey() {
  const key = process.env.QA_REVIEW_SIGNING_SECRET;
  assert(key && Buffer.byteLength(key) >= 32, 503, "REVIEW_UNAVAILABLE", "Konfigurasi penanda review belum tersedia.");
  return key;
}

function signature(payload: string, key: string) {
  return createHmac("sha256", key).update("qa-workbook-review:v1:").update(payload).digest();
}

function issueReceipt(receipt: Receipt, key: string) {
  const payload = Buffer.from(JSON.stringify(receipt)).toString("base64url");
  return `${payload}.${signature(payload, key).toString("base64url")}`;
}

function fileHash(bytes: Buffer) {
  return createHash("sha256").update(bytes).digest("hex");
}

function targetUrl(value: string) {
  const invalid = () => new Fault(422, "REVIEW_TARGET_DENIED", "Gunakan satu URL HTTPS publik tanpa login, query, atau fragmen.");
  if (!/^https:\/\//iu.test(value) || /[?#\\\u0000-\u0020\u007f]/u.test(value)) throw invalid();
  let url: URL;
  try { url = new URL(value); } catch { throw invalid(); }
  if (url.protocol !== "https:" || url.port || url.username || url.password || url.pathname.startsWith("//") || isIP(url.hostname) ||
      !/^[a-z0-9-]+(?:\.[a-z0-9-]+)+$/iu.test(url.hostname) ||
      /\.(?:local|localhost|internal|test|invalid|example|onion|home|lan)$/iu.test(url.hostname)) throw invalid();
  return url.href;
}

const limitations = [
  "Review aturan lokal terhadap satu dokumen HTML. JavaScript, CSS eksternal, login, subhalaman dan aturan bisnis tidak diperiksa.",
  "Bukti berasal dari markup yang dapat dibaca. Tampilan aktual dan fungsi interaktif belum diuji.",
  "Cakupan dibandingkan berdasarkan label dan kata kunci. Usulan perlu ditinjau manual.",
];

export async function reviewWorkbook(
  source: Source, target: string, ownerId: string, key: string, fetchPage = readPublicHtml,
): Promise<WorkbookReviewResponse> {
  const url = targetUrl(target);
  let preview: Awaited<ReturnType<typeof previewXlsx>>;
  try { preview = await previewXlsx(source.bytes); }
  catch { throw new Fault(422, "INVALID_WORKBOOK", "Workbook harus memakai template Test Case XLSX yang didukung."); }
  const base = {
    engine: "local_rules" as const, agentExecuted: false as const, targetUrl: url,
    fileName: source.fileName, fileSha256: preview.fileHash, caseCount: preview.cases.length,
  };
  let html: string;
  try { ({ html } = await fetchPage(url)); }
  catch (error) {
    if (!(error instanceof Fault)) throw error;
    return {
      ...base, status: "page_unreadable", proposals: [], reviewToken: null, expiresAt: null,
      limitations: [...limitations, "Target tidak dapat dibaca dalam batas pembacaan HTTPS publik. Cakupan halaman tidak dapat dinilai."],
    };
  }
  const proposals = suggestWorkbookCoverage(html, preview.cases);
  const expires = Date.now() + lifetimeMs;
  return {
    ...base, status: "reviewed", proposals,
    limitations: proposals.length ? limitations : [...limitations, "Tidak ada celah yang dapat diusulkan dari fitur yang dikenali. Ini tidak menjamin cakupan lengkap."],
    reviewToken: proposals.length ? issueReceipt({
      ownerId, identity: source.identity, sha256: preview.fileHash, expires, proposals,
    }, key) : null,
    expiresAt: proposals.length ? new Date(expires).toISOString() : null,
  };
}

export async function exportWorkbookReview(source: Source, input: z.infer<typeof approvalSchema>, ownerId: string, key: string) {
  const segments = input.reviewToken.split(".");
  const [payload, mac] = segments;
  const invalid = () => new Fault(400, "INVALID_REVIEW_TOKEN", "Penanda review tidak valid.");
  if (segments.length !== 2 || !/^[A-Za-z0-9_-]+$/u.test(payload) || !/^[A-Za-z0-9_-]{43}$/u.test(mac)) throw invalid();
  const expected = signature(payload, key);
  const received = Buffer.from(mac, "base64url");
  if (received.length !== expected.length || !timingSafeEqual(received, expected)) throw invalid();
  let receipt: Receipt;
  try { receipt = JSON.parse(Buffer.from(payload, "base64url").toString("utf8")); } catch { throw invalid(); }
  assert(receipt.ownerId === ownerId, 403, "REVIEW_OWNER_MISMATCH", "Penanda review tidak tersedia untuk akun ini.");
  assert(receipt.expires > Date.now(), 409, "REVIEW_EXPIRED", "Review kedaluwarsa. Jalankan review kembali.");
  assert(receipt.identity === source.identity && receipt.sha256 === fileHash(source.bytes), 409, "REVIEW_SOURCE_CHANGED", "Sumber tidak cocok dengan workbook saat review.");
  const approved = new Set(input.approvedIds);
  const proposals = receipt.proposals.filter(p => approved.has(p.id));
  assert(approved.size > 0 && approved.size === input.approvedIds.length && proposals.length === approved.size,
    400, "INVALID_REVIEW_APPROVAL", "Pilih ID usulan unik dari review ini.");
  try { return await appendWorkbookReview(source.bytes, proposals); }
  catch { throw new Fault(422, "REVIEW_EXPORT_UNAVAILABLE", "Draft tidak dapat ditambahkan dalam batas ukuran atau kapasitas workbook."); }
}

async function versionSource(ctx: Context, input: z.infer<typeof versionReview> | z.infer<typeof versionExport>): Promise<Source> {
  const source = await readVerifiedArtifactVersionBytes(ctx.client, ctx.config, ctx.ownerId,
    input.jobId, input.deliverableId, input.versionId);
  assert(source.kind === "test_case" && /\.xlsx$/iu.test(source.fileName), 422, "INVALID_WORKBOOK", "Sumber harus versi Test Case XLSX.");
  return { ...source, identity: `version:${input.jobId}:${input.deliverableId}:${input.versionId}` };
}

async function uploadSource(request: Request, fields: readonly string[]) {
  const type = request.headers.get("content-type") ?? "";
  assert(/^multipart\/form-data\s*;/iu.test(type), 415, "MULTIPART_REQUIRED", "Kirim formulir multipart XLSX atau ID versi dalam JSON.");
  const bytes = await boundedBytes(request, TESTING_XLSX_MAX_BYTES + 65_536);
  const form = await new Response(new Uint8Array(bytes), { headers: { "content-type": type } }).formData()
    .catch(() => { throw new Fault(400, "INVALID_MULTIPART", "Form multipart tidak valid."); });
  const keys = [...form.keys()];
  const file = form.get("file");
  assert(keys.length === fields.length + 1 && new Set(keys).size === keys.length &&
    fields.every(k => typeof form.get(k) === "string") && file instanceof File,
    400, "INVALID_MULTIPART", "Field unggahan review tidak valid atau berulang.");
  assert(file.size <= TESTING_XLSX_MAX_BYTES, 413, "BODY_TOO_LARGE", "Workbook melebihi 3 MiB.");
  assert(file.size > 0 && /^[A-Za-z0-9][A-Za-z0-9_. -]{0,114}\.xlsx$/iu.test(file.name),
    422, "INVALID_WORKBOOK", "Unggah workbook .xlsx dengan nama file yang didukung.");
  return { form, source: { fileName: file.name, bytes: Buffer.from(await file.arrayBuffer()), identity: `upload:${file.name}` } };
}

const isJson = (request: Request) => /^application\/json(?:\s*;|\s*$)/iu.test(request.headers.get("content-type") ?? "");

export async function reviewTestingWorkbook(request: Request, ctx: Context) {
  const key = signingKey();
  if (isJson(request)) {
    const input = await body(request, versionReview);
    return reviewWorkbook(await versionSource(ctx, input), input.targetUrl, ctx.ownerId, key);
  }
  const { form, source } = await uploadSource(request, ["targetUrl", "authorized"]);
  const input = parse(reviewSchema, { targetUrl: form.get("targetUrl"), authorized: form.get("authorized") === "true" });
  return reviewWorkbook(source, input.targetUrl, ctx.ownerId, key);
}

export async function downloadReviewedWorkbook(request: Request, ctx: Context) {
  const key = signingKey();
  let source: Source, input: z.infer<typeof approvalSchema>;
  if (isJson(request)) {
    const version = await body(request, versionExport);
    source = await versionSource(ctx, version);
    input = version;
  } else {
    const upload = await uploadSource(request, ["reviewToken", "approvedIds"]);
    source = upload.source;
    let ids: unknown;
    try { ids = JSON.parse(String(upload.form.get("approvedIds"))); }
    catch { throw new Fault(400, "INVALID_REVIEW_APPROVAL", "approvedIds harus berupa array JSON."); }
    input = parse(approvalSchema, { reviewToken: upload.form.get("reviewToken"), approvedIds: ids });
  }
  const result = await exportWorkbookReview(source, input, ctx.ownerId, key);
  const fileName = source.fileName.replace(/\.xlsx$/iu, "").replace(/[^\w .-]/gu, "_").slice(0, 95);
  return new Response(new Uint8Array(result), { headers: {
    "Content-Type": mime,
    "Content-Disposition": `attachment; filename="${fileName}_review_draft.xlsx"`,
    "Cache-Control": "private, no-store",
    "X-Content-Type-Options": "nosniff",
  } });
}
