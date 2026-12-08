import "./only";
import { lookup } from "node:dns/promises";
import { request as httpsRequest } from "node:https";
import { BlockList, isIP } from "node:net";
import { Readable } from "node:stream";
import { createBrotliDecompress, createGunzip, createInflate } from "node:zlib";
import { scopeUrl } from "../contracts/requests";
import { assert, Fault } from "./errors";

const nonPublic = new BlockList();
for (const [address, prefix] of [
  ["0.0.0.0", 8], ["10.0.0.0", 8], ["100.64.0.0", 10], ["127.0.0.0", 8],
  ["169.254.0.0", 16], ["172.16.0.0", 12], ["192.0.0.0", 24], ["192.0.2.0", 24],
  ["192.88.99.0", 24], ["192.168.0.0", 16], ["198.18.0.0", 15], ["198.51.100.0", 24],
  ["203.0.113.0", 24], ["224.0.0.0", 3],
] as const) nonPublic.addSubnet(address, prefix, "ipv4");

export const DISCOVERY_BODY_LIMIT = 2 * 1024 * 1024;
export const DISCOVERY_TIMEOUT_MS = 10_000;
export const DISCOVERY_MAX_REDIRECTS = 3;
const SITEMAP_BODY_LIMIT = 512 * 1024;
const SITEMAP_TIMEOUT_MS = 3_000;
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

const allowedHost = (url: URL) => url.protocol === "https:" && !url.port && !url.username && !url.password &&
  !isIP(url.hostname) && /^[a-z0-9-]+(?:\.[a-z0-9-]+)+$/i.test(url.hostname) &&
  !/\.(?:local|localhost|internal|test|invalid|example|onion|home|lan)$/i.test(url.hostname);

function unavailable() {
  return new Fault(422, "DISCOVERY_UNAVAILABLE", "Halaman HTML publik tidak dapat dibaca. Tambahkan URL manual.");
}

async function resolvePublicIPv4(hostname: string, signal: AbortSignal) {
  const addresses = await new Promise<Awaited<ReturnType<typeof resolveAll>>>((resolve, reject) => {
    const abort = () => reject(unavailable());
    signal.addEventListener("abort", abort, { once: true });
    resolveAll(hostname).then(resolve, reject).finally(() => signal.removeEventListener("abort", abort));
  }).catch(() => { throw unavailable(); });
  assert(addresses.length && addresses.every(({ address, family }) =>
    family === 4 && !nonPublic.check(address, "ipv4")), 422, "DISCOVERY_TARGET_DENIED",
  "Pemindaian hanya mendukung host HTTPS publik melalui IPv4.");
  return addresses[0].address;
}

function resolveAll(hostname: string) {
  return lookup(hostname, { family: 4, all: true });
}

export async function readBoundedStream(
  source: Readable,
  encoding: string | undefined,
  maxBytes: number,
): Promise<string> {
  const normalized = encoding?.trim().toLowerCase() ?? "";
  let decoderStream: Readable = source;
  if (normalized === "gzip" || normalized === "x-gzip") {
    decoderStream = source.pipe(createGunzip());
  } else if (normalized === "deflate") {
    decoderStream = source.pipe(createInflate());
  } else if (normalized === "br") {
    decoderStream = source.pipe(createBrotliDecompress());
  } else if (normalized && normalized !== "identity") {
    source.destroy();
    throw unavailable();
  }

  return new Promise<string>((resolve, reject) => {
    let settled = false;
    let rawBytes = 0;
    let outBytes = 0;
    const chunks: Buffer[] = [];
    const fail = () => {
      if (settled) return;
      settled = true;
      source.destroy();
      if (decoderStream !== source) decoderStream.destroy();
      reject(unavailable());
    };
    if (decoderStream !== source) {
      source.on("data", (chunk: Buffer) => {
        rawBytes += chunk.length;
        if (rawBytes > maxBytes) fail();
      });
      source.on("error", fail);
    }
    decoderStream.on("error", fail);
    decoderStream.on("data", (chunk: Buffer) => {
      outBytes += chunk.length;
      if (outBytes > maxBytes) {
        fail();
        return;
      }
      chunks.push(chunk);
    });
    decoderStream.on("end", () => {
      if (settled) return;
      settled = true;
      try { resolve(new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks, outBytes))); }
      catch { reject(unavailable()); }
    });
  });
}

type HopResult =
  | { kind: "body"; text: string }
  | { kind: "redirect"; location: string };

async function fetchHop(
  url: URL,
  address: string,
  signal: AbortSignal,
  accept: string,
  contentTypePattern: RegExp,
  maxBytes: number,
): Promise<HopResult> {
  return new Promise<HopResult>((resolve, reject) => {
    const req = httpsRequest(url, {
      method: "GET", signal, agent: false, family: 4,
      // Connect only to the validated address. Preserve the original TLS name and Host.
      lookup: (_hostname, _options, callback) => callback(null, address, 4),
      headers: {
        accept,
        "accept-encoding": "gzip, deflate, br, identity",
        "user-agent": "QA-Dashboard-Link-Discovery/1.0",
      },
    }, response => {
      const status = response.statusCode ?? 0;
      const location = response.headers.location;
      if (REDIRECT_STATUSES.has(status) && typeof location === "string" && location.trim()) {
        response.destroy();
        resolve({ kind: "redirect", location: location.trim() });
        return;
      }
      const type = response.headers["content-type"] ?? "";
      const encoding = response.headers["content-encoding"];
      const contentLength = Number(response.headers["content-length"]);
      if (status !== 200 || !contentTypePattern.test(type) ||
          (Number.isFinite(contentLength) && contentLength > maxBytes)) {
        response.destroy();
        reject(unavailable());
        return;
      }
      readBoundedStream(response, encoding, maxBytes).then(
        text => resolve({ kind: "body", text }),
        () => reject(unavailable()),
      );
    });
    req.on("error", () => reject(unavailable()));
    req.end();
  });
}

export type PublicFetchDeps = {
  resolveIp?: (hostname: string, signal: AbortSignal) => Promise<string>;
  fetchOne?: (
    url: URL,
    address: string,
    signal: AbortSignal,
    accept: string,
    contentTypePattern: RegExp,
    maxBytes: number,
  ) => Promise<HopResult>;
};

export async function fetchPublicText(
  target: string,
  options: {
    accept: string;
    contentTypePattern: RegExp;
    maxBytes: number;
    timeoutMs: number;
    maxRedirects?: number;
    deps?: PublicFetchDeps;
  },
): Promise<{ text: string; url: URL }> {
  assert(!target.includes("#"), 422, "DISCOVERY_TARGET_DENIED", "Gunakan URL publik tanpa fragmen.");
  let current = new URL(target);
  assert(allowedHost(current), 422, "DISCOVERY_TARGET_DENIED", "Gunakan host HTTPS publik pada port standar.");
  // Never forward tokens in a supplied query.
  assert(!current.search && !current.hash && current.pathname.startsWith("/") && !current.pathname.startsWith("//"),
    422, "DISCOVERY_TARGET_DENIED", "Gunakan URL publik tanpa parameter query.");

  const signal = AbortSignal.timeout(options.timeoutMs);
  const maxRedirects = options.maxRedirects ?? DISCOVERY_MAX_REDIRECTS;
  const resolveIp = options.deps?.resolveIp ?? resolvePublicIPv4;
  const fetchOne = options.deps?.fetchOne ?? fetchHop;
  const visited = new Set<string>([current.href]);

  for (let hop = 0; hop <= maxRedirects; hop++) {
    const address = await resolveIp(current.hostname, signal);
    const res = await fetchOne(current, address, signal, options.accept, options.contentTypePattern, options.maxBytes);
    if (res.kind === "body") return { text: res.text, url: current };
    if (hop === maxRedirects) throw unavailable();
    let next: URL;
    try { next = new URL(res.location, current); }
    catch { throw unavailable(); }
    assert(allowedHost(next) && !next.search && !next.hash && next.pathname.startsWith("/") && !next.pathname.startsWith("//"),
      422, "DISCOVERY_TARGET_DENIED", "Redirect mengarah ke host atau URL yang tidak diizinkan.");
    if (visited.has(next.href)) throw unavailable();
    visited.add(next.href);
    current = next;
  }
  throw unavailable();
}

const voidTags = new Set("area base br col embed hr img input link meta param source track wbr".split(" "));
const ignored = new Set("head script style template noscript textarea title xmp iframe noembed noframes svg math select object dialog details".split(" "));
const rawText = new Set("script style textarea title xmp iframe noembed noframes".split(" "));

export function* staticHtmlElements(html: string) {
  const tokens = /<!--[\s\S]*?(?:-->|$)|<![^>]*>|<(\/?)([a-zA-Z][a-zA-Z0-9:-]*)(?=[\s/>])((?:"[^"]*"|'[^']*'|[^'"<>])*)>/g;
  const ancestors: { tag: string; hidden: boolean }[] = [];
  for (const match of html.matchAll(tokens)) {
    if (!match[2]) continue;
    const tag = match[2].toLowerCase();
    const parent = ancestors.at(-1);
    if (parent && rawText.has(parent.tag) && !(match[1] && tag === parent.tag)) continue;
    if (match[1]) {
      let index = ancestors.length - 1;
      while (index >= 0 && ancestors[index].tag !== tag) index--;
      if (index >= 0) ancestors.length = index;
      continue;
    }
    const attrs = new Map<string, string>();
    for (const attr of match[3].matchAll(/([^\s"'<>/=]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g)) {
      const key = attr[1].toLowerCase();
      if (!attrs.has(key)) attrs.set(key, attr[2] ?? attr[3] ?? attr[4] ?? "");
    }
    const hidden = Boolean(parent?.hidden || ignored.has(tag) || attrs.has("hidden") || attrs.has("inert") ||
      attrs.get("aria-hidden")?.toLowerCase() === "true" ||
      /(?:display\s*:\s*none|visibility\s*:\s*hidden)/i.test(attrs.get("style") ?? ""));
    if (!voidTags.has(tag)) ancestors.push({ tag, hidden });
    yield { tag, attrs, hidden };
  }
}

export function visibleLinkCandidates(html: string, page: URL): string[] {
  const base = new URL(page.href);
  base.hash = "";
  const urls = new Set<string>();
  for (const { tag, attrs, hidden } of staticHtmlElements(html)) {
    if (tag === "base" && attrs.has("href")) return [];
    // Skip constructs that depend on markup or navigation state we do not emulate.
    const raw = attrs.get("href")?.trim();
    if (hidden || tag !== "a" || !raw || attrs.has("download")) continue;
    try {
      const url = new URL(raw.replace(/&amp;/gi, "&"), base);
      if (!url.hash) url.hash = "";
      if (url.origin === base.origin && url.href !== base.href && scopeUrl.safeParse(url.href).success) urls.add(url.href);
    } catch { continue; }
    if (urls.size === 40) break;
  }
  return [...urls];
}

export function parseSitemapUrls(xml: string, page: URL, limit = 40): string[] {
  const base = new URL(page.href);
  base.hash = "";
  const urls = new Set<string>();
  for (const match of xml.matchAll(/<loc\b[^>]*>([\s\S]*?)<\/loc>/gi)) {
    const raw = match[1].trim()
      .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, "$1")
      .replace(/&amp;/gi, "&")
      .trim();
    if (!raw) continue;
    try {
      const url = new URL(raw);
      if (url.origin === base.origin && url.href !== base.href && !url.hash && !url.search &&
          scopeUrl.safeParse(url.href).success) {
        urls.add(url.href);
      }
    } catch { continue; }
    if (urls.size >= limit) break;
  }
  return [...urls];
}

export async function discoverSitemapLinks(page: URL, deps?: PublicFetchDeps): Promise<string[]> {
  try {
    const sitemapUrl = new URL("/sitemap.xml", page.origin).href;
    const { text, url } = await fetchPublicText(sitemapUrl, {
      accept: "application/xml, text/xml, text/plain;q=0.5",
      contentTypePattern: /^(?:(?:application|text)\/(?:xml|[\w.+-]+\+xml)|text\/plain)\s*(?:;|$)/i,
      maxBytes: SITEMAP_BODY_LIMIT,
      timeoutMs: SITEMAP_TIMEOUT_MS,
      maxRedirects: 2,
      deps,
    });
    if (url.origin !== page.origin) return [];
    return parseSitemapUrls(text, page, 40);
  } catch {
    return [];
  }
}

export async function readPublicHtml(target: string, deps?: PublicFetchDeps): Promise<{ html: string; url: URL }> {
  const { text, url } = await fetchPublicText(target, {
    accept: "text/html, application/xhtml+xml;q=0.9",
    contentTypePattern: /^text\/html\s*(?:;|$)/i,
    maxBytes: DISCOVERY_BODY_LIMIT,
    timeoutMs: DISCOVERY_TIMEOUT_MS,
    maxRedirects: DISCOVERY_MAX_REDIRECTS,
    deps,
  });
  return { html: text, url };
}

export async function discoverLinks(target: string, deps?: PublicFetchDeps): Promise<string[]> {
  const { html, url } = await readPublicHtml(target, deps);
  const links = new Set<string>(visibleLinkCandidates(html, url));
  if (links.size < 40) {
    for (const candidate of await discoverSitemapLinks(url, deps)) {
      links.add(candidate);
      if (links.size >= 40) break;
    }
  }
  return [...links];
}
