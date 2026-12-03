import "./only";
import { createHash } from "node:crypto";
import type { ReviewProposal } from "../contracts/testing-review";
import type { WorkbookCase } from "./testing-workbook-model";

const tags = /<!--[\s\S]*?(?:-->|$)|<![^>]*>|<(\/?)([a-z][a-z0-9:-]*)(?=[\s/>])((?:"[^"]*"|'[^']*'|[^'"<>])*)>|([^<]+)/giu;
const attributes = /([^\s"'<>/=]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/gu;
const voidTags = new Set("area base br col embed hr img input link meta param source track wbr".split(" "));
const rawTags = new Set("script style title textarea xmp iframe noembed noframes".split(" "));
const ignoredTags = new Set("head script style template noscript title textarea xmp iframe noembed noframes svg math select object details dialog".split(" "));
const proposalLimit = 12;

function clean(value: string) {
  return value.replace(/&(?:amp|quot|apos|nbsp|lt|gt|#\d{1,7}|#x[\da-f]{1,6});/giu, entity => {
    const names: Record<string, string> = { amp: "&", quot: '"', apos: "'", nbsp: " ", lt: "<", gt: ">" };
    const key = entity.slice(1, -1).toLowerCase();
    if (key in names) return names[key];
    const n = key.startsWith("#x") ? Number.parseInt(key.slice(2), 16) : Number(key.slice(1));
    return n > 31 && n <= 0x10ffff && !(n >= 0xd800 && n <= 0xdfff) ? String.fromCodePoint(n) : " ";
  }).replace(/[\u0000-\u001f\u007f\s]+/gu, " ").trim().slice(0, 120);
}

type Evidence = { kind: ReviewProposal["kind"]; label: string; href?: string };
type Entry = {
  tag: string;
  hidden: boolean;
  attrs: Map<string, string>;
  text: string;
  field?: Evidence["kind"];
};

function visibleFeatures(html: string): Evidence[] {
  const stack: Entry[] = [];
  const candidates: Evidence[] = [];
  const labels = new Map<string, string>();
  const fieldIds: Array<{ id: string; kind: Evidence["kind"] }> = [];
  const lastTag = (tag: string) => {
    let index = stack.length - 1;
    while (index >= 0 && stack[index].tag !== tag) index--;
    return index;
  };
  const close = (entry: Entry) => {
    if (entry.hidden) return;
    const label = clean(entry.text);
    if (entry.tag === "label" && label) {
      const id = entry.attrs.get("for");
      if (id) labels.set(id, label);
      if (entry.field) candidates.push({ kind: entry.field, label });
    }
    const href = entry.attrs.get("href");
    if (entry.tag === "a" && label && href && /^\/(?!\/)[^\s\\?#]*$/u.test(href) && !entry.attrs.has("download")) {
      candidates.push({ kind: "navigation", label, href });
    }
  };
  for (const match of html.matchAll(tags)) {
    const tag = match[2]?.toLowerCase();
    const parent = stack.at(-1);
    if (parent && rawTags.has(parent.tag) && !(match[1] && tag === parent.tag)) continue;
    if (match[4] && !parent?.hidden) {
      for (const entry of stack) {
        if ((entry.tag === "label" || entry.tag === "a") && entry.text.length < 240) entry.text += match[4].slice(0, 240);
      }
    }
    if (!tag) continue;
    if (match[1]) {
      const index = lastTag(tag);
      if (index >= 0) for (const entry of stack.splice(index).reverse()) close(entry);
      continue;
    }
    if (stack.length >= 100) return [];
    const attrs = new Map<string, string>();
    for (const attr of match[3].matchAll(attributes)) {
      const key = attr[1].toLowerCase();
      if (!attrs.has(key)) attrs.set(key, attr[2] ?? attr[3] ?? attr[4] ?? "");
    }
    // A base element could change the destination of even a root-relative link.
    if (tag === "base" && attrs.has("href")) return [];
    const hidden = Boolean(parent?.hidden || ignoredTags.has(tag) || attrs.has("hidden") || attrs.has("inert") ||
      attrs.get("aria-hidden")?.toLowerCase() === "true" ||
      /display\s*:\s*none|visibility\s*:\s*hidden/iu.test(attrs.get("style") ?? ""));
    if (tag === "input" && !hidden && !attrs.has("disabled") && !attrs.has("readonly") &&
        !stack.some(e => e.tag === "fieldset" && e.attrs.has("disabled"))) {
      const type = attrs.get("type")?.toLowerCase() ?? "text";
      const kind = type === "search" ? "search" : /^(?:text|email|tel|url|number)$/u.test(type) && attrs.has("required") ? "required_field" : null;
      if (kind) {
        const wrapper = stack[lastTag("label")];
        const id = attrs.get("id");
        if (wrapper) wrapper.field = kind;
        else if (id) fieldIds.push({ id, kind });
      }
    }
    if (!voidTags.has(tag)) stack.push({ tag, hidden, attrs, text: "" });
    if (candidates.length >= 150 || fieldIds.length >= 150) break;
  }
  for (const { id, kind } of fieldIds) {
    const label = labels.get(id);
    if (label) candidates.push({ kind, label });
  }
  return candidates;
}

const normalized = (text: string) => text.normalize("NFKC").toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim();
const intent: Record<Evidence["kind"], RegExp> = {
  navigation: /\b(?:tautan|link|klik|click|navigasi|navigation)\b/u,
  search: /\b(?:cari|pencarian|search|filter)\b/u,
  required_field: /\b(?:wajib|required|kosong|empty|mandatory)\b/u,
};

export function suggestWorkbookCoverage(html: string, cases: WorkbookCase[]): ReviewProposal[] {
  const caseTexts = cases.map(c => normalized(`${c.title} ${c.steps} ${c.expected}`));
  const seen = new Set<string>();
  const proposals: ReviewProposal[] = [];
  for (const { kind, label, href } of visibleFeatures(html)) {
    const terms = normalized(label);
    if (terms.length < 2) continue;
    const key = `${kind}:${terms}:${href ?? ""}`;
    if (seen.has(key)) continue;
    seen.add(key);
    if (caseTexts.some(text => ` ${text} `.includes(` ${terms} `) && intent[kind].test(text))) continue;
    const quoted = `“${label}”`;
    const test = kind === "navigation" ? {
      title: `Periksa tujuan tautan ${quoted}`,
      evidence: `Tautan berlabel ${quoted} mengarah ke ${href} pada HTML.`.slice(0, 300),
      steps: `Buka halaman yang direview. Temukan tautan ${quoted}. Periksa alamat tautan tanpa membuka tujuannya.`,
      expected: `Tautan ${quoted} terlihat dan alamatnya mengarah ke ${href?.slice(0, 180)}.`,
    } : kind === "search" ? {
      title: `Periksa kesiapan kolom pencarian ${quoted}`,
      evidence: `Kolom dengan label ${quoted} menggunakan tipe search pada HTML.`,
      steps: `Buka halaman yang direview. Temukan kolom ${quoted}, fokuskan dengan Tab, lalu ketik dan hapus kata contoh tanpa submit.`,
      expected: `Kolom ${quoted} dapat difokuskan, menerima teks, dan dapat dikosongkan kembali.`,
    } : {
      title: `Periksa penanda wajib untuk ${quoted}`,
      evidence: `Kolom berlabel ${quoted} memiliki atribut required pada HTML.`,
      steps: `Buka halaman yang direview. Temukan kolom ${quoted} dan periksa penanda wajib pada browser tanpa submit.`,
      expected: `Kolom ${quoted} dikenali browser sebagai kolom wajib diisi.`,
    };
    proposals.push({
      id: createHash("sha256").update(key).digest("hex").slice(0, 24),
      kind,
      ...test,
      reason: "Tidak ditemukan case yang menyebut label ini dan jenis pemeriksaan yang relevan.",
    });
    if (proposals.length === proposalLimit) break;
  }
  return proposals;
}
