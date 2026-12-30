import { requestUrl, scopeUrl } from "@/contracts/requests";

// Shared scope helpers for the Generate Test Case wizard (Steps 1-2). Pure so tests can cover them.
export type ScopeSource = "scan" | "manual" | "saved";
export type ScopeItem = { url: string; selected: boolean; source: ScopeSource };

export const MAX_SCOPE_URLS = 12;
export const MAX_SCOPE_MESSAGE = "Maksimal 12 URL dipilih. Lepas centang URL lain sebelum memilih yang ini.";
export const RESET_PENDING_MESSAGE = "Setujui reset cakupan atau batalkan perubahan URL awal/environment sebelum melanjutkan.";

export const scopeSourceLabel: Record<ScopeSource, string> = { scan: "Scan", manual: "Manual", saved: "Tersimpan" };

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

// Scan results merge into the one visible list: an existing manual/saved row stays a single row.
export function mergeScopeItems(items: ScopeItem[], candidates: string[]): ScopeItem[] {
  const next = items.map(item => ({ ...item }));
  for (const raw of candidates) {
    const href = hrefOf(raw);
    const index = next.findIndex(item => hrefOf(item.url) === href);
    if (index >= 0) next[index] = { ...next[index], source: "scan" };
    else next.push({ url: href, selected: false, source: "scan" });
  }
  return next;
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
