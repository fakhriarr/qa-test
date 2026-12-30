import { HttpError } from "@/components/api-client";
import { scanReasons, type RequestScanSource, type RequestScanUpdate } from "@/contracts/hunt-scan";
import { requestUrl, scopeUrl } from "@/contracts/requests";

// Shared scope helpers for the Generate Test Case wizard (Steps 1-2). Pure so tests can cover them.
export type ScopeSource = "scan" | "manual" | "saved";
export type ScopeItem = { url: string; selected: boolean; source: ScopeSource };

export type { RequestScanSource, RequestScanUpdate };

export const MAX_SCOPE_URLS = 12;
export const MAX_SCOPE_ITEMS = 100;
export const MAX_SCOPE_MESSAGE = "Maksimal 12 URL dipilih. Lepas centang URL lain sebelum memilih yang ini.";
export const RESET_PENDING_MESSAGE = "Setujui reset cakupan atau batalkan perubahan URL awal/environment sebelum melanjutkan.";

export const scopeSourceLabel: Record<ScopeSource, string> = { scan: "Scan", manual: "Manual", saved: "Tersimpan" };

// Client fallback to /discovery is only for a missing/broken endpoint, never for draft/auth/domain errors.
export function shouldFallbackScan(error: unknown) {
  if (!(error instanceof HttpError)) return true;
  if (["DRAFT_NOT_FOUND", "DRAFT_LOCKED", "REVISION_CONFLICT", "SCAN_TARGET", "SCAN_BUSY", "INVALID_REQUEST"].includes(error.code)) return false;
  return error.status === 404 || error.status === 405 || error.status >= 500;
}

export function canonicalHref(value: string): string | null {
  try {
    return new URL(value).href;
  } catch {
    return null;
  }
}

export const hrefOf = (value: string) => canonicalHref(value.trim()) ?? value.trim();

export function resolveManualScopeUrl(raw: string, target: string): { url?: string; error?: string } {
  const value = raw.trim();
  if (!value) return {};
  let candidate = value;
  if (value.startsWith("#")) {
    const base = target.trim();
    if (!requestUrl.safeParse(base).success) {
      return { error: "Isi URL awal yang valid di langkah pertama sebelum menambah anchor seperti #fitur." };
    }
    candidate = `${new URL(base).href}${value}`;
  }
  if (!scopeUrl.safeParse(candidate).success) {
    return { error: "URL cakupan harus HTTP(S) lengkap (boleh memakai #anchor nonkosong tanpa kredensial), atau tulis #anchor bila URL awal sudah valid." };
  }
  return { url: new URL(candidate).href };
}

export type ScopeMergeResult = { items: ScopeItem[]; added: number; truncated: number };

// Scan results merge into the one visible list. An existing row keeps its selected state and source
// (Manual/Tersimpan stay as they are); rows missing from the new result are kept; new URLs are unselected.
export function mergeScopeItems(items: ScopeItem[], candidates: string[]): ScopeMergeResult {
  const next = items.map(item => ({ ...item }));
  const seen = new Set(next.map(item => hrefOf(item.url)));
  let added = 0;
  let truncated = 0;
  for (const raw of candidates) {
    const href = hrefOf(raw);
    if (seen.has(href)) continue;
    seen.add(href);
    if (next.length >= MAX_SCOPE_ITEMS) {
      truncated++;
      continue;
    }
    next.push({ url: href, selected: false, source: "scan" });
    added++;
  }
  return { items: next, added, truncated };
}

export const selectedScopeUrls = (items: ScopeItem[]) => items.filter(item => item.selected).map(item => item.url);

export function toggleScopeItem(items: ScopeItem[], index: number): { items: ScopeItem[]; error: string | null } {
  const item = items[index];
  if (!item) return { items, error: null };
  if (!item.selected && selectedScopeUrls(items).length >= MAX_SCOPE_URLS) return { items, error: MAX_SCOPE_MESSAGE };
  return { items: items.map((entry, position) => position === index ? { ...entry, selected: !entry.selected } : entry), error: null };
}

// Adds a manual URL as a checked row, or re-checks an existing row instead of duplicating it.
export function addManualScopeItem(items: ScopeItem[], raw: string, targetUrl: string): { items: ScopeItem[]; error: string | null } {
  const resolved = resolveManualScopeUrl(raw, targetUrl);
  if (!resolved.url) return { items, error: resolved.error ?? null };
  const href = resolved.url;
  const existing = items.findIndex(item => hrefOf(item.url) === href);
  if (existing >= 0) {
    if (items[existing].selected) return { items, error: "URL ini sudah ada di daftar." };
    if (selectedScopeUrls(items).length >= MAX_SCOPE_URLS) return { items, error: MAX_SCOPE_MESSAGE };
    return { items: items.map((item, index) => index === existing ? { ...item, selected: true } : item), error: null };
  }
  if (selectedScopeUrls(items).length >= MAX_SCOPE_URLS) return { items, error: MAX_SCOPE_MESSAGE };
  return { items: [...items, { url: href, selected: true, source: "manual" }], error: null };
}

export function editScopeItem(items: ScopeItem[], index: number, raw: string): { items: ScopeItem[]; error: string | null } {
  const value = raw.trim();
  if (!scopeUrl.safeParse(value).success) {
    return { items, error: "URL cakupan harus HTTP(S) lengkap, boleh memakai #anchor nonkosong tanpa kredensial." };
  }
  const href = new URL(value).href;
  if (items.some((item, position) => position !== index && hrefOf(item.url) === href)) {
    return { items, error: "URL ini sudah ada di daftar." };
  }
  return { items: items.map((item, position) => position === index ? { ...item, url: href } : item), error: null };
}

// A saved draft without a known origin shows the neutral label "Tersimpan".
export function draftScopeItems(scopeUrls: string[] | undefined): ScopeItem[] {
  return (scopeUrls ?? []).map(url => ({ url, selected: true, source: "saved" }));
}

export function scopeResetPending(
  hasCoverage: boolean,
  context: { targetUrl: string; environment: string } | null,
  current: { targetUrl: string; environment: string },
) {
  return hasCoverage && Boolean(context) &&
    (current.targetUrl.trim() !== context!.targetUrl || current.environment !== context!.environment);
}

// Result copy distinguishes Deep Scan from the scan-import and fast-discovery fallbacks.
export function scanResultMessage(result: Pick<RequestScanUpdate, "source" | "candidates" | "reasons">, truncated = 0): string {
  const count = result.candidates.length;
  let message: string;
  if (result.source === "deep-scan") {
    message = count > 0
      ? `${count} URL dari Deep Scan (crawl multi-halaman). Centang yang ingin diuji.`
      : "Deep Scan selesai, tetapi tidak ada URL same-origin yang ditemukan. Tambahkan URL manual di bawah.";
  } else if (result.source === "scan-import") {
    message = count > 0
      ? `${count} URL dari inventaris browser (scan import). Centang yang ingin diuji.`
      : "Inventaris browser (scan import) terbaca, tetapi tidak ada tautan same-origin yang terlihat di halaman tersebut — tambahkan URL manual di bawah.";
  } else {
    message = count > 0
      ? `Deep Scan tidak tersedia; ${count} tautan dari HTML awal. Centang yang ingin diuji.`
      : "Deep Scan tidak tersedia; tidak ada tautan publik ditemukan pada HTML statis awal. Situs berbasis JavaScript mungkin tidak mengembalikan tautan — tambahkan URL manual di bawah.";
  }
  const notes: string[] = result.reasons
    .filter(reason => reason !== "fallback" && reason !== "imported")
    .map(reason => scanReasons[reason] as string | undefined)
    .filter((note): note is string => Boolean(note));
  if (truncated > 0) notes.push(`Sebanyak ${truncated} kandidat tidak ditambahkan karena daftar sudah mencapai ${MAX_SCOPE_ITEMS} URL.`);
  return notes.length > 0 ? `${message} ${notes.join(" ")}` : message;
}
