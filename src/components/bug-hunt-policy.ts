import { BUG_HUNT_CREDENTIALS_MESSAGE, BUG_HUNT_FOCUS, containsCredentialPattern } from "@/contracts/bug-hunt";
import { HttpError } from "@/components/api-client";
import type { BugHuntFocus, BugHuntOriginCheckStatus } from "@/contracts/bug-hunt";

// Pure helpers for the Bug Hunt focus picker, dummy-submit gate, run-mode labels and credential guard.
export const focuses: readonly BugHuntFocus[] = BUG_HUNT_FOCUS;

export const focusLabel: Record<BugHuntFocus, string> = {
  functional: "Fungsional",
  visual: "Tampilan",
  content: "Konten",
  validation: "Validasi",
  data_consistency: "Konsistensi data",
  passive_security: "Keamanan pasif",
};

export const focusDescription: Record<BugHuntFocus, string> = {
  functional: "Alur interaksi, tombol, formulir, dan navigasi halaman.",
  visual: "Tata letak, responsivitas, kontras, dan konsistensi tampilan.",
  content: "Teks, label, informasi produk, dan kelengkapan pesan.",
  validation: "Kolom wajib, format dan batas nilai input, serta pesan error formulir.",
  data_consistency: "Kesesuaian angka, status, dan data yang sama di daftar, detail, dan ringkasan.",
  passive_security: "Keamanan pasif: header respons, atribut cookie, dan informasi yang terlihat; tanpa uji penyerangan.",
};

export const LOGIN_GATED_COPY =
  "Halaman di balik login: tambahkan sebagai target manual atau gunakan QA Scan Import. " +
  "Jangan masukkan username, password, token, atau cookie — Bug Analyst memakai login yang tersimpan di sisinya.";

export const ORIGIN_NOT_TRUSTED_MESSAGE =
  "Origin ini tidak lagi terverifikasi sebagai staging tepercaya. Matikan opsi kirim data dummy atau hubungi operator.";

export const DUMMY_SUBMIT_RULES = [
  "Hanya membuat data baru berawalan [QA], dengan email dummy @example.com.",
  "Maksimal 10 data tersimpan per run.",
  "Tanpa edit atau hapus data, pembayaran, kirim email/WA/notifikasi, dan upload file.",
  "Hanya untuk staging tepercaya.",
] as const;

export { BUG_HUNT_CREDENTIALS_MESSAGE };

export const credentialIssue = (value: string) => containsCredentialPattern(value) ? BUG_HUNT_CREDENTIALS_MESSAGE : null;
export const prohibitionCredentialIssue = (lines: string[]) =>
  lines.some(containsCredentialPattern) ? BUG_HUNT_CREDENTIALS_MESSAGE : null;

// ---- Origin preflight / dummy-submit gate ----
export type OriginCheckResult = "checking" | "verified_staging" | "unverified" | "error";
export type OriginCheckState = { key: string; result: OriginCheckResult } | null;
export const originCheckKey = (environmentId: string, startUrl: string) => JSON.stringify([environmentId, startUrl]);

export type DummyGate = {
  allowed: boolean;
  // What the status line should show; "idle" means no check is relevant yet.
  status: "idle" | OriginCheckResult;
  reason: string | null;
};

export function dummySubmitGate(input: {
  environmentId: string; startUrl: string; supported: boolean; urlValid: boolean; check: OriginCheckState;
}): DummyGate {
  const { environmentId, startUrl, supported, urlValid, check } = input;
  if (!environmentId) return { allowed: false, status: "idle", reason: "Pilih environment dan isi URL awal lebih dulu. Tanpa itu cakupan tetap read-only." };
  if (environmentId === "production") return { allowed: false, status: "idle", reason: "Production selalu read-only." };
  if (environmentId !== "staging") return { allowed: false, status: "idle", reason: "Hanya untuk staging tepercaya; production dan origin tak terverifikasi tetap read-only." };
  if (!urlValid) return { allowed: false, status: "idle", reason: "Isi URL awal HTTPS yang valid agar origin dapat diperiksa." };
  if (!supported) return { allowed: false, status: "idle", reason: "Pemeriksaan origin tidak tersedia di mode ini; cakupan tetap read-only." };
  const current = check && check.key === originCheckKey(environmentId, startUrl) ? check.result : null;
  if (!current || current === "checking") return { allowed: false, status: "checking", reason: "Memeriksa origin…" };
  if (current === "verified_staging") return { allowed: true, status: current, reason: null };
  if (current === "error") return { allowed: false, status: current, reason: "Status origin tidak dapat diperiksa; cakupan tetap read-only. Ubah URL atau muat ulang halaman untuk memeriksa lagi." };
  return { allowed: false, status: current, reason: "Hanya untuk staging tepercaya; origin ini belum terverifikasi, jadi cakupan tetap read-only. Hubungi operator untuk mendaftarkannya." };
}

// Settled states where an existing opt-in must be dropped (never while a check is still in flight).
export const shouldClearDummyOption = (gate: DummyGate, environmentId: string) =>
  !gate.allowed && (gate.status !== "checking" || environmentId !== "staging");

// The server recomputes permission; the client simply never asks when the gate is closed.
export function briefForRequest<B extends object>(brief: B, gate: DummyGate): B {
  const { options: _options, ...rest } = brief as B & { options?: { submitDummyData?: boolean } };
  return (gate.allowed && _options?.submitDummyData === true ? { ...rest, options: { submitDummyData: true } } : rest) as B;
}

// ---- Run mode label ----
export type RunMode = { kind: "readonly" | "dummy_submit" | "legacy"; label: string; reason: string | null };
type ModeSource = {
  environmentId: string; options?: { submitDummyData?: boolean };
  policyVersion?: string;
  authorization?: { origin?: string | null; mode?: string; originCheck?: { status: BugHuntOriginCheckStatus | string } } | null;
};
const LEGACY_POLICIES = new Set(["read-only-v1", "open-readonly-v1"]);

export function runMode(snapshot: ModeSource): RunMode {
  const legacy: RunMode = { kind: "legacy", label: "Read-only (snapshot lama)", reason: "Run dibuat sebelum opsi data dummy tersedia; selalu read-only." };
  if (snapshot.policyVersion && LEGACY_POLICIES.has(snapshot.policyVersion)) return legacy;
  if (snapshot.policyVersion === "bug-hunt-policy-v2" && !snapshot.authorization) return legacy;
  const wants = snapshot.options?.submitDummyData === true;
  const auth = snapshot.authorization;
  if (wants && snapshot.environmentId === "staging" && auth?.originCheck?.status === "verified_staging" &&
    (!auth.mode || auth.mode === "staging_dummy_submit")) {
    return { kind: "dummy_submit", label: "Staging dummy submit", reason: null };
  }
  if (snapshot.environmentId === "production") return { kind: "readonly", label: "Read-only", reason: "Production selalu read-only." };
  if (wants) return { kind: "readonly", label: "Read-only", reason: "Origin tidak terverifikasi sebagai staging tepercaya, jadi data dummy tidak dikirim." };
  return { kind: "readonly", label: "Read-only", reason: "Opsi kirim data dummy tidak diaktifkan." };
}

// Same wording as the review step before a run exists.
export function plannedMode(brief: { options?: { submitDummyData?: boolean } }, gate: DummyGate, environmentId: string): RunMode {
  if (gate.allowed && brief.options?.submitDummyData === true) return { kind: "dummy_submit", label: "Staging dummy submit", reason: null };
  return { kind: "readonly", label: "Read-only", reason: gate.allowed ? "Opsi kirim data dummy tidak diaktifkan." : gate.reason ?? (environmentId === "production" ? "Production selalu read-only." : null) };
}

// ---- ORIGIN_NOT_TRUSTED handling ----
// Start accepted (201) but dispatch refused: the response carries the run plus an error; the run stays scope_locked/not_sent.
export function startRefusal(started: unknown): string | null {
  const error = (started as { error?: { code?: string; message?: string } } | null)?.error;
  return error?.code === "ORIGIN_NOT_TRUSTED" ? error.message || ORIGIN_NOT_TRUSTED_MESSAGE : null;
}
// dispatch / retry / reconcile (or a 422 start without runId) rejected with ORIGIN_NOT_TRUSTED.
export function originRefusal(error: unknown): string | null {
  return error instanceof HttpError && error.code === "ORIGIN_NOT_TRUSTED" ? error.message || ORIGIN_NOT_TRUSTED_MESSAGE : null;
}
