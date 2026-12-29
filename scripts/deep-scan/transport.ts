import { createHash, randomBytes } from "node:crypto";
import type { IncomingMessage } from "node:http";
import { request } from "node:https";
import type { BrowserContext } from "playwright-core";
import { bugHuntPublicUrl } from "../../src/contracts/bug-hunt";
import { readBoundedStream, resolvePublicIPv4 } from "../../src/server/discovery";

// Any public HTTPS site may be scanned, so read-only has to be enforced here: only GET leaves this
// process (plus one granted login POST), and GETs whose URL reads like an action are never sent.
const ACTION = new RegExp("(?:^|[^a-z0-9])(?:" + [
  "log-?out", "sign-?out", "log-?off", "keluar", "delete", "remove", "destroy", "hapus", "revoke", "unsubscribe",
  "deactivate", "activate", "disable", "toggle", "submit", "update", "create", "reset", "confirm", "approve", "reject",
  "cancel", "batalkan", "setujui", "tolak", "pay", "bayar", "purchase", "publish", "restore", "impersonate",
].join("|") + ")(?:$|[^a-z0-9])", "i");
const LOGIN = /(?:^|[/._-])(?:log-?in|sign-?in|masuk|auth|oauth2?|sso|saml2?|accounts?)(?:$|[/._-])/i;
const FILE = /\.(?:pdf|zip|gz|rar|7z|docx?|xlsx?|pptx?|csv|png|jpe?g|gif|webp|avif|svg|ico|mp[34]|webm|mov|woff2?|ttf|apk|exe|dmg|json|txt|css|m?js|map|rss|atom)$/i;

function decoded(value: string) {
  // Encoded separators, dots and nested escapes could hide the real path from the checks below.
  if (/%(?:2f|5c|2e|25|0|1|7f)/i.test(value)) return null;
  try { return decodeURIComponent(value); } catch { return null; }
}
const words = (value: string) => value.replace(/([a-z0-9])([A-Z])/g, "$1-$2");

export function parseUrl(raw: string, base: string) {
  if (!raw || raw.length > 2048 || /[\\\s]/.test(raw.trim())) return null;
  try {
    const url = new URL(raw.trim(), base);
    return url.username || url.password ? null : url;
  } catch { return null; }
}

export function readable(url: URL) {
  const path = decoded(url.pathname);
  if (path === null || path.startsWith("//") || ACTION.test(words(path))) return false;
  let query = url.search;
  try { query = decodeURIComponent(query.replace(/\+/g, " ")); } catch { return false; }
  return !ACTION.test(words(query)) && !/[?&]_method=/i.test(query);
}

export const loginLike = (url: URL) => LOGIN.test(url.pathname) || LOGIN.test(url.hostname.split(".")[0]);

/** Decides whether a discovered link may become a page of this scan. */
export function pageUrl(raw: string, base: string, origin: string):
  { url: URL } | { skip: "external" | "unsafe" | "query" | "type" } {
  const url = parseUrl(raw, base);
  if (!url || url.origin !== origin) return { skip: "external" };
  url.hash = "";
  if (!readable(url)) return { skip: "unsafe" };
  if (url.search) return { skip: "query" };
  if (FILE.test(url.pathname)) return { skip: "type" };
  return bugHuntPublicUrl.safeParse(url.href).success ? { url } : { skip: "unsafe" };
}

/** Recognises submitted credentials afterwards without keeping them: only salted hashes are stored. */
export class Secrets {
  private readonly salt = randomBytes(16);
  private marks: { length: number; hash: string; urls: boolean }[] = [];
  private hash(value: string) { return createHash("sha256").update(this.salt).update(value.toLowerCase()).digest("base64"); }

  add(value: string, urls: boolean) {
    if (value.length >= 3) this.marks.push({ length: value.length, hash: this.hash(value), urls });
  }

  has(text: string, isUrl = false) {
    return this.marks.some(({ length, hash, urls }) => {
      if (isUrl && !urls) return false;
      for (let at = 0; at + length <= text.length; at++) if (this.hash(text.slice(at, at + length)) === hash) return true;
      return false;
    });
  }

  clear() { this.marks = []; }
}

const uuid = /[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}/gi;
export const tokenLike = (text: string) =>
  /eyJ[\w-]{8,}|[0-9a-f]{32,}|(?=\w*\d)(?=\w*[A-Z])(?=\w*[a-z])\w{32,}/.test(text.replace(uuid, ""));

export type Connection = { address: string; port?: number; ca?: Buffer };
export async function publicConnection(origin: string, signal: AbortSignal): Promise<Connection> {
  return { address: await resolvePublicIPv4(new URL(origin).hostname, signal) };
}

export class Limit extends Error {}
type Kind = "document" | "asset" | "data" | "sitemap" | "login";
export type Reply = { status: number; type: string; text: string; location?: string };
const MB = 1024 * 1024;
const caps: Record<Kind, number> = { document: 2 * MB, asset: 4 * MB, data: 2 * MB, sitemap: MB, login: MB };
const dropped = /^(?::|sec-|proxy-|x-forwarded|(?:host|cookie|origin|referer|connection|content-length|accept-encoding|transfer-encoding|user-agent|upgrade.*|te|trailer|expect|forwarded)$)/i;

// The browser has no network of its own. This is the only way out: one origin, one pinned public address.
export class PinnedSite {
  private requests = 0;
  private bytes = 0;
  private slots = { page: 0, part: 0 };
  private active = 0;
  private granted = false;
  private readonly cache = new Map<string, Reply>();

  constructor(readonly origin: string, private context: BrowserContext,
    private connection: Connection, private signal: AbortSignal, private maxRequests = 600) {}

  /** Allows exactly one POST, consumed by the next login request. */
  grantLogin(open: boolean) { this.granted = open; }

  async read(url: URL, kind: Kind, init: { headers?: Record<string, string>; body?: string } = {}): Promise<Reply> {
    const post = kind === "login";
    if (url.origin !== this.origin || url.username || url.password) throw new Error("origin");
    if (post ? !this.granted || init.body === undefined : init.body !== undefined) throw new Error("method");
    if (!post && kind !== "asset" && !readable(url)) throw new Error("action");
    if (Object.keys(init.headers ?? {}).some(name => /^x-(?:http-)?method/i.test(name))) throw new Error("method");
    if (post) this.granted = false;
    const cached = kind === "asset" ? this.cache.get(url.href) : undefined;
    if (cached) return cached;
    if (++this.requests > this.maxRequests || this.bytes > 60 * MB) throw new Limit();

    const lane = kind === "asset" || kind === "data" ? "part" : "page";
    const slot = Math.max(Date.now(), this.slots[lane]);
    this.slots[lane] = slot + (lane === "page" ? 250 : 25);
    await new Promise(resolve => setTimeout(resolve, Math.max(0, slot - Date.now())));
    while (this.active >= 6 && !this.signal.aborted) await new Promise(resolve => setTimeout(resolve, 20));
    this.signal.throwIfAborted();
    this.active++;
    try {
      const reply = await this.send(url, kind, init);
      this.bytes += reply.text.length;
      if (kind === "asset" && reply.status === 200 && this.cache.size < 200) this.cache.set(url.href, reply);
      return reply;
    } finally {
      this.active--;
    }
  }

  private async send(url: URL, kind: Kind, init: { headers?: Record<string, string>; body?: string }): Promise<Reply> {
    const post = kind === "login";
    const cookie = (await this.context.cookies(url.href)).map(c => c.name + "=" + c.value).join("; ");
    const headers: Record<string, string> = {};
    for (const [name, value] of Object.entries(init.headers ?? {})) if (!dropped.test(name)) headers[name.toLowerCase()] = value;
    headers.accept ??= kind === "document" ? "text/html,application/xhtml+xml" : "*/*";
    headers["accept-encoding"] = "gzip, deflate, br";
    headers["user-agent"] = "Mozilla/5.0 (compatible; DeepScan/1.0)";
    if (cookie) headers.cookie = cookie;
    if (post) Object.assign(headers, { origin: this.origin, referer: this.origin + "/", "content-length": String(Buffer.byteLength(init.body!)) });
    const { address, port, ca } = this.connection;
    const signal = AbortSignal.any([this.signal, AbortSignal.timeout(8000)]);
    const response = await new Promise<IncomingMessage>((resolve, reject) => {
      const req = request(url, {
        method: post ? "POST" : "GET", agent: false, signal, family: 4, port: port ?? 443, ca, headers,
        // Connect only to the address validated at the start; keep the original TLS name and Host.
        lookup: (_name, options, done) => options.all
          ? (done as unknown as (e: null, a: { address: string; family: number }[]) => void)(null, [{ address, family: 4 }])
          : done(null, address, 4),
      }, resolve);
      // Never surface the underlying error: it may describe the request.
      req.on("error", () => reject(new Error("network")));
      req.end(init.body);
    });
    try {
      const status = response.statusCode ?? 0;
      await this.store(url, response.headers["set-cookie"] ?? []);
      const type = response.headers["content-type"] ?? "";
      const reply: Reply = { status, type, text: "", location: response.headers.location };
      const mime = type.split(";")[0].trim().toLowerCase();
      if (kind === "document" && !(status === 200 || status === 401)) return reply;
      if (kind === "sitemap" && status !== 200 || status === 204 || status >= 300 && status < 400) return reply;
      if (kind === "document" && !/^(?:text\/html|application\/xhtml\+xml)$/.test(mime)) {
        if (status === 401) return reply;
        throw new Error("type");
      }
      if (kind === "sitemap" && !/xml|text\/plain/.test(mime)) return { ...reply, status: 404 };
      reply.text = await readBoundedStream(response, response.headers["content-encoding"], caps[kind]);
      return reply;
    } finally {
      response.destroy();
    }
  }

  // Cookies live only in the isolated context, host-only, whatever wider domain the site asked for.
  private async store(url: URL, lines: string[]) {
    for (const line of lines) {
      const [pair, ...attrs] = line.split(/;\s*/);
      const separator = pair.indexOf("=");
      if (separator < 1) continue;
      const attr = (name: string) => attrs.find(a => a.toLowerCase().startsWith(name + "="))?.slice(name.length + 1);
      const has = (name: string) => attrs.some(a => a.toLowerCase() === name);
      const domain = attr("domain")?.replace(/^\./, "").toLowerCase();
      if (domain && url.hostname !== domain && !url.hostname.endsWith("." + domain)) continue;
      const path = attr("path") ?? "/";
      const maxAge = attr("max-age"), date = attr("expires");
      const now = Date.now() / 1000;
      let expires = maxAge !== undefined ? now + Number(maxAge) : date ? Date.parse(date) / 1000 : -1;
      if (!Number.isFinite(expires)) expires = -1;
      if (expires !== -1 && expires <= now) expires = 1;
      await this.context.addCookies([{ name: pair.slice(0, separator).trim(), value: pair.slice(separator + 1).trim(),
        url: this.origin + (path.startsWith("/") && !path.includes("\\") ? path : "/"),
        secure: has("secure"), httpOnly: has("httponly"), expires }]).catch(() => {});
    }
  }
}
