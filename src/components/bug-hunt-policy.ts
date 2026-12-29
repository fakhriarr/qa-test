import { BUG_HUNT_CREDENTIALS_MESSAGE, BUG_HUNT_FOCUS, containsCredentialPattern } from "@/contracts/bug-hunt";
import type { BugHuntFocus } from "@/contracts/bug-hunt";

// Pure helpers for the Bug Hunt focus picker, run-mode labels and credential guard.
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
  "Halaman di balik login: jika formulir login muncul saat scan, isi di sana; sesi ditutup saat scan selesai. " +
  "Jika tidak, tambahkan target manual atau gunakan QA Scan Import. " +
  "Jangan masukkan username, password, token, atau cookie ke draf atau target manual.";

export { BUG_HUNT_CREDENTIALS_MESSAGE };

export const credentialIssue = (value: string) => containsCredentialPattern(value) ? BUG_HUNT_CREDENTIALS_MESSAGE : null;
export const prohibitionCredentialIssue = (lines: string[]) =>
  lines.some(containsCredentialPattern) ? BUG_HUNT_CREDENTIALS_MESSAGE : null;

// Form submission with test data needs no opt-in flag any more: the request never carries options,
// and a stale `options` from an older draft is dropped so it cannot be replayed.
export function briefForRequest<B extends object>(brief: B): B {
  const { options: _options, ...rest } = brief as B & { options?: unknown };
  return rest as B;
}

// ---- Run mode label ----
export type RunMode = { kind: "readonly" | "dummy_submit" | "legacy"; label: string; reason: string | null };
type ModeSource = { environmentId: string; policyVersion?: string };
// Policy v3: non-production runs may submit forms with test data; production and older snapshots stay read-only.
const CURRENT_POLICY = "bug-hunt-policy-v3";

export function runMode(snapshot: ModeSource): RunMode {
  if (snapshot.policyVersion && snapshot.policyVersion !== CURRENT_POLICY) {
    return { kind: "legacy", label: "Read-only (snapshot lama)", reason: "Run dibuat sebelum mode kirim form data uji tersedia; selalu read-only." };
  }
  if (snapshot.environmentId === "production") return { kind: "readonly", label: "Read-only", reason: "Production selalu read-only." };
  return { kind: "dummy_submit", label: "Kirim form data uji", reason: null };
}

// Same wording as the review step before a run exists.
export function plannedMode(environmentId: string): RunMode {
  if (environmentId === "production") return { kind: "readonly", label: "Read-only", reason: "Production selalu read-only." };
  return { kind: "dummy_submit", label: "Kirim form data uji", reason: null };
}
