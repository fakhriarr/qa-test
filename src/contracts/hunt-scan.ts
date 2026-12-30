import { z } from "zod";
import { bugHuntRevision, bugHuntTarget } from "./bug-hunt";

const job = bugHuntRevision.extend({ scanId: z.uuidv4() });
export const scanCommand = z.discriminatedUnion("action", [
  job.extend({ action: z.enum(["begin", "poll", "cancel", "finish"]) }),
  // RSA-3072 ciphertext of the login. Plain credentials are not part of any contract.
  job.extend({ action: z.literal("resume"), envelope: z.string().regex(/^[A-Za-z0-9+/]{512}$/) }),
]);
export type ScanCommand = z.infer<typeof scanCommand>;
export const scanRequest = z.strictObject({
  scope: z.string().regex(/^[a-f0-9]{64}$/), url: z.url(), command: scanCommand,
});
export type ScanRequest = z.infer<typeof scanRequest>;

export const scanReasons = {
  pages: "Batas jumlah halaman tercapai.",
  depth: "Batas kedalaman tautan tercapai.",
  duration: "Batas waktu scan tercapai.",
  requests: "Batas permintaan atau ukuran data tercapai.",
  inventory: "Batas jumlah kandidat tercapai.",
  access: "Akses ke sebagian halaman ditolak.",
  external: "Sebagian halaman mengalihkan ke domain lain dan tidak diperiksa.",
  failed: "Sebagian halaman gagal dimuat.",
  manual: "Ada halaman yang perlu login manual (SSO, MFA, CAPTCHA, atau formulir tidak standar).",
  expired: "Sesi login berakhir saat scan berlangsung.",
  login: "Halaman yang memerlukan login dilewati.",
  waited: "Waktu tunggu login habis.",
  idle: "Dashboard berhenti memantau scan.",
  cancelled: "Scan dibatalkan.",
  unsafe: "Tautan logout atau yang bisa mengubah data tidak dibuka.",
  query: "Tautan dengan parameter query tidak dibuka.",
  type: "Tautan ke berkas (PDF, gambar, unduhan) tidak dibuka.",
  imported: "Kandidat dari QA Scan Import ikut ditambahkan.",
  fallback: "Worker Deep Scan tidak dapat dihubungi. Ini hasil pemindaian cepat halaman awal.",
} as const;
export type ScanReason = keyof typeof scanReasons;
// By-design exclusions: worth telling, but they do not make a result partial.
const notes: ReadonlySet<ScanReason> = new Set(["unsafe", "query", "type", "imported"]);
export const isPartial = (reasons: readonly ScanReason[]) => reasons.some(reason => !notes.has(reason));

const count = z.number().int().nonnegative().max(10000);
export const scanProgress = z.strictObject({ discovered: count, visited: count, skipped: count });
export type ScanProgress = z.infer<typeof scanProgress>;
export const scanUpdate = z.strictObject({
  scanId: z.uuidv4(), revision: z.number().int().positive(),
  status: z.enum(["running", "login", "manual", "finished", "cancelled"]),
  reason: z.enum(["required", "invalid", "expired", "attempts"]).optional(),
  publicKey: z.string().regex(/^[a-zA-Z0-9+/]+=*$/).max(900).optional(),
  stats: scanProgress,
  reasons: z.array(z.enum(Object.keys(scanReasons) as [ScanReason, ...ScanReason[]])).max(Object.keys(scanReasons).length),
  targets: z.array(bugHuntTarget).max(100),
});
export type ScanUpdate = z.infer<typeof scanUpdate>;

// Generate Test Case scan response (POST /api/v1/drafts/{draftId}/scans):
// the scan view without targets, plus the result origin and flat candidate URLs.
export const requestScanSource = z.enum(["deep-scan", "scan-import", "discovery"]);
export const requestScanUpdate = scanUpdate.omit({ targets: true }).extend({
  source: requestScanSource,
  candidates: z.array(z.string().max(2048)).max(100),
});
export type RequestScanSource = z.infer<typeof requestScanSource>;
export type RequestScanUpdate = z.infer<typeof requestScanUpdate>;

// Scope URL validators shared with Generate Test Case (fragments allowed for scope, not for targets).
export { requestUrl, scopeUrl } from "./requests";
