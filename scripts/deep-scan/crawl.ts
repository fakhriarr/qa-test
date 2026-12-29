import { generateKeyPairSync, privateDecrypt, randomUUID, type KeyObject } from "node:crypto";
import type { BrowserContext } from "playwright-core";
import { z } from "zod";
import type { BugHuntTarget } from "../../src/contracts/bug-hunt";
import type { ScanReason, ScanRequest, ScanUpdate } from "../../src/contracts/hunt-scan";
import { type DeepScanResult, parseSitemapUrls } from "../../src/server/discovery";
import { Tab, type View } from "./render";
import { type Connection, Limit, loginLike, pageUrl, parseUrl, PinnedSite, readable, Secrets, tokenLike } from "./transport";

const credentials = z.strictObject({ user: z.string().min(1).max(160), password: z.string().min(1).max(192) });
export const limits = { pages: 25, depth: 4, urls: 300, childrenPerType: 8, targets: 100, duration: 120_000, loginWait: 300_000, attempts: 3, requests: 600 };
export type Limits = typeof limits;

type Item = { url: URL; depth: number };
type Load =
  | { mode: "page"; url: URL; view: View }
  // own: the form sits on the requested address itself instead of behind a redirect.
  | { mode: "login" | "manual"; url: URL; view?: View; own: boolean }
  | { mode: "skip"; reason: ScanReason };
type Entry = { url: string; children: Pick<BugHuntTarget, "kind" | "label" | "locator">[] };

/** Time that only runs while the crawler works, so typing a password never eats the scan budget. */
class Budget {
  private timer?: ReturnType<typeof setTimeout>;
  private since = 0;
  constructor(private left: number, private done: () => void) {}
  run() {
    this.stop();
    this.since = Date.now();
    this.timer = setTimeout(this.done, Math.max(0, this.left));
    this.timer.unref();
  }
  stop() {
    if (!this.timer) return;
    clearTimeout(this.timer);
    this.timer = undefined;
    this.left -= Date.now() - this.since;
  }
  add(ms: number) { this.left = Math.max(0, this.left) + ms; }
}

export class Crawl {
  readonly state: ScanUpdate;
  private readonly origin: string;
  private readonly stop = new AbortController();
  private readonly secrets = new Secrets();
  private readonly site: PinnedSite;
  private readonly tab: Tab;
  private readonly budget: Budget;
  private readonly wait: Budget;
  private readonly urls = new Map<string, "queued" | "visited" | "skipped">();
  private readonly aliases = new Set<string>();
  private readonly entries = new Map<string, Entry>();
  private queue: Item[] = [];
  private locked: Item[] = [];
  // Pages that showed a form on their own address; read again once signed in.
  private revisit: Item[] = [];
  private entrance?: URL;
  private manualOnly = false;
  private anchor?: URL;
  private startHref: string;
  private key?: KeyObject;
  private signedIn = false;
  private held: { cookies: string[]; storage: string[] } = { cookies: [], storage: [] };
  private extended = false;
  private failures = 0;
  private pauses = 0;
  private pagesLeft: number;
  private sitemapDue = true;
  // The page that proved the login worked, so it is not requested a second time.
  private opened?: { href: string; result: Load };
  closed = false;

  constructor(readonly input: ScanRequest, private context: BrowserContext, connection: Connection, private max: Limits = limits) {
    this.origin = new URL(input.url).origin;
    this.startHref = new URL(input.url).href;
    this.state = { scanId: input.command.scanId, revision: input.command.revision, status: "running",
      stats: { discovered: 0, visited: 0, skipped: 0 }, reasons: [], targets: [] };
    this.site = new PinnedSite(this.origin, context, connection, this.stop.signal, max.requests);
    this.tab = new Tab(context, this.site, this.secrets);
    this.pagesLeft = max.pages;
    this.budget = new Budget(max.duration, () => void this.end("duration"));
    this.wait = new Budget(max.loginWait, () => void this.end("waited"));
  }

  private warn(reason: ScanReason) {
    if (!this.state.reasons.includes(reason)) this.state.reasons.push(reason);
  }

  private count() {
    const states = [...this.urls.values()];
    this.state.stats = { discovered: states.length, visited: states.filter(s => s === "visited").length,
      skipped: states.filter(s => s === "skipped").length };
  }

  private enqueue(raw: string, base: string, depth: number) {
    const result = pageUrl(raw, base, this.origin);
    if ("skip" in result) {
      if (result.skip === "external") return;
      this.warn(result.skip);
      const url = parseUrl(raw, base)!;
      url.hash = "";
      // Counted once, never reported: the address itself may hold a token.
      if (!this.urls.has(url.href) && this.urls.size < this.max.urls) this.urls.set(url.href, "skipped");
      return this.count();
    }
    const { url } = result;
    if (this.urls.has(url.href) || this.aliases.has(url.href)) return;
    if (this.urls.size >= this.max.urls) return this.warn("inventory");
    const deep = depth > this.max.depth, secret = this.sensitive(url.pathname, true);
    if (deep) this.warn("depth");
    if (secret) this.warn("unsafe");
    this.urls.set(url.href, deep || secret ? "skipped" : "queued");
    if (!deep && !secret) this.queue.push({ url, depth });
    this.count();
  }

  private sensitive(text: string, isUrl = false) {
    let clear = text;
    if (isUrl) try { clear = decodeURIComponent(text); } catch { return true; }
    return tokenLike(clear) || this.secrets.has(clear, isUrl) || this.held.cookies.some(value => clear.includes(value)) ||
      !isUrl && this.held.storage.some(value => clear.includes(value));
  }

  /** A label naming an account or a secret is replaced, never reported, in both full scans and peek(). */
  private neutralLabel(label: string, fallback: string, index: number, seen?: Set<string>) {
    const shown = label.trim();
    return !shown || /\S@\S/.test(shown) || this.sensitive(shown) || seen?.has(shown) ? `${fallback} ${index + 1}` : shown;
  }

  /** Session values change while scanning, so they are looked up right before anything is written down. */
  private async refreshHeld(storage: string[]) {
    const cookies = (await this.context.cookies()).flatMap(({ value }) => {
      try { return [value, decodeURIComponent(value)]; } catch { return [value]; }
    });
    this.held = { storage, cookies: cookies.filter(value => /^[\w.~+=:-][\w.~+/=:-]{7,}$/.test(value) && /\d/.test(value)) };
  }

  private async sitemap() {
    this.sitemapDue = false;
    const maps = [new URL("/sitemap.xml", this.origin)];
    for (let index = 0; index < Math.min(maps.length, 5); index++) {
      const reply = await this.site.read(maps[index], "sitemap");
      if (reply.status !== 200) continue;
      for (const raw of parseSitemapUrls(reply.text, new URL(this.input.url), this.max.urls)) {
        const url = new URL(raw);
        if (/\.xml$/i.test(url.pathname)) { if (!maps.some(map => map.href === url.href)) maps.push(url); }
        else this.enqueue(raw, this.origin, 1);
      }
    }
  }

  private async load(target: URL): Promise<Load> {
    const seen = new Set<string>();
    let url = target;
    for (let hop = 0; hop < 6; hop++) {
      if (seen.has(url.href)) break;
      seen.add(url.href);
      const reply = await this.site.read(url, "document");
      let next: string | undefined;
      let view: View | undefined;
      if (reply.status >= 300 && reply.status < 400) next = reply.location ?? "";
      else if (reply.status === 403 || reply.status === 429) return { mode: "skip", reason: "access" };
      else if (reply.status === 401 && !reply.text) return { mode: "manual", url, own: false };
      else if (reply.status !== 200 && reply.status !== 401) return { mode: "skip", reason: "failed" };
      else {
        view = await this.tab.open(url, reply.text);
        next = view.jump;
      }
      if (next !== undefined) {
        const to = parseUrl(next, url.href);
        if (!to) return { mode: "skip", reason: "failed" };
        to.hash = "";
        if (to.origin !== this.origin) return loginLike(to) ? { mode: "manual", url, own: false } : { mode: "skip", reason: "external" };
        if (!readable(to)) return { mode: "skip", reason: "unsafe" };
        url = to;
        continue;
      }
      const at = parseUrl(view!.url, url.href);
      if (!at || at.origin !== this.origin) return { mode: "skip", reason: "failed" };
      at.hash = "";
      if (view!.gate) return { mode: view!.gate, url: at, view, own: reply.status === 200 && at.pathname === target.pathname };
      return reply.status === 401 ? { mode: "manual", url: at, own: false } : { mode: "page", url: at, view: view! };
    }
    return { mode: "skip", reason: "failed" };
  }

  private async record(item: Item, url: URL, view: View) {
    await this.refreshHeld(view.held);
    if (this.closed) return;
    const final = new URL(url.href);
    final.search = "";
    const checked = pageUrl(final.href, this.origin, this.origin);
    // The start address was chosen by the user; everything else has to pass the page rules.
    const href = "url" in checked && !this.sensitive(final.pathname, true) ? checked.url.href : item.url.href;
    if (href !== item.url.href) {
      this.urls.delete(item.url.href);
      this.aliases.add(item.url.href);
      if (item.url.href === this.startHref) this.startHref = href;
      this.queue = this.queue.filter(other => other.url.href !== href);
    }
    this.urls.set(href, "visited");
    const children: Entry["children"] = [];
    for (const [kind, list, fallback] of [["section", view.sections, "Bagian"], ["popup_trigger", view.dialogs, "Dialog"]] as const) {
      if (list.length > this.max.childrenPerType) this.warn("inventory");
      const labels = new Set<string>();
      list.slice(0, this.max.childrenPerType).forEach(({ label, locator }, index) => {
        const shown = this.neutralLabel(label, fallback, index, labels);
        labels.add(shown);
        children.push({ kind, label: shown, locator: locator && !this.sensitive(locator) ? locator : null });
      });
    }
    this.entries.set(href, { url: href, children });
    if (view.links.length > 300) this.warn("inventory");
    for (const raw of view.links) this.enqueue(raw, url.href, item.depth + 1);
    this.count();
  }

  private skip(item: Item, reason: ScanReason) {
    if (this.urls.get(item.url.href) !== "visited") this.urls.set(item.url.href, "skipped");
    this.warn(reason);
    this.count();
  }

  private async visit(item: Item) {
    const ready = this.opened?.href === item.url.href ? this.opened.result : undefined;
    this.opened = undefined;
    const result = ready ?? await this.load(item.url);
    if (this.closed) return;
    this.pagesLeft--;
    await this.accept(item, result);
  }

  private async accept(item: Item, result: Load) {
    if (result.mode === "skip") return this.skip(item, result.reason);
    if (result.mode === "page") {
      if (this.signedIn) this.anchor ??= item.url;
      return this.record(item, result.url, result.view);
    }
    const loginPage = result.own && loginLike(result.url);
    if (this.signedIn) {
      // Sites may keep showing their login page to signed-in users.
      if (loginPage && result.view) return this.record(item, result.url, result.view);
      if (result.mode === "manual") return this.skip(item, "manual");
      if (await this.stillSignedIn()) return this.skip(item, "access");
      if (this.closed) return;
      this.signedIn = false;
      this.warn("expired");
      this.locked.unshift(item);
      return this.pause("expired");
    }
    if (result.mode === "login") this.entrance ??= result.url;
    else this.manualOnly = true;
    if (result.own && result.view) {
      await this.record(item, result.url, result.view);
      this.revisit.push(item);
    } else this.locked.push(item);
  }

  private async stillSignedIn() {
    if (!this.anchor) return false;
    const { mode } = await this.load(this.anchor);
    return mode === "page";
  }

  private pause(reason: ScanUpdate["reason"]) {
    if (this.closed) return;
    this.budget.stop();
    this.wait.run();
    this.state.reason = reason;
    if (!this.entrance || reason === "attempts" || ++this.pauses > 8) {
      this.state.status = "manual";
      this.warn("manual");
      return;
    }
    const pair = generateKeyPairSync("rsa", { modulusLength: 3072 });
    this.key = pair.privateKey;
    this.state.publicKey = pair.publicKey.export({ type: "spki", format: "der" }).toString("base64");
    this.state.status = "login";
  }

  async start() {
    this.budget.run();
    await this.tab.start();
    const start = new URL(this.input.url);
    this.urls.set(start.href, "queued");
    this.queue.push({ url: start, depth: 0 });
    this.count();
    await this.walk();
  }

  async resume(envelope: string) {
    const key = this.key;
    if (this.closed || !key || !this.entrance) return;
    // The key pair works once: a replayed envelope finds nothing to open it.
    this.key = undefined;
    delete this.state.publicKey;
    delete this.state.reason;
    this.state.status = "running";
    this.wait.stop();
    this.budget.run();
    const verdict = await this.signIn(key, envelope).catch(error => {
      if (error instanceof Limit) return this.end("requests").then(() => null);
      throw error;
    });
    if (this.closed) return;
    if (verdict === null) return;
    if (verdict === "manual") {
      this.entrance = undefined;
      return this.pause("required");
    }
    if (verdict === "invalid") {
      await this.context.clearCookies();
      return this.pause(++this.failures >= this.max.attempts ? "attempts" : "invalid");
    }
    this.failures = 0;
    this.signedIn = true;
    if (!this.extended) {
      this.extended = true;
      // First successful login: the private area gets its own allowance.
      this.pagesLeft = Math.max(0, this.pagesLeft) + this.max.pages;
      this.state.reasons = this.state.reasons.filter(reason => reason !== "pages");
      this.budget.add(this.max.duration);
      this.budget.run();
    }
    this.sitemapDue = true;
    const again = [...this.locked, ...this.revisit];
    this.locked = [];
    this.revisit = [];
    this.queue.unshift(...again);
    await this.walk();
  }

  private async signIn(key: KeyObject, envelope: string): Promise<"ok" | "invalid" | "manual"> {
    // Validate the form again right before use; it may have changed while the user was typing.
    const door = this.locked[0]?.url ?? this.entrance!;
    const before = await this.load(door);
    if (before.mode === "page") {
      this.opened = { href: door.href, result: before };
      return "ok";
    }
    if (before.mode !== "login" || !before.view?.form) return "manual";
    const clear = privateDecrypt({ key, oaepHash: "sha256" }, Buffer.from(envelope, "base64"));
    let attempt;
    try {
      const { user, password } = credentials.parse(JSON.parse(clear.toString()));
      this.secrets.add(password, true);
      this.secrets.add(user, user.includes("@"));
      attempt = await this.tab.signIn(before.view.form, user, password);
    } catch {
      return "invalid";
    } finally {
      clear.fill(0);
    }
    if (this.closed) return "invalid";
    if (attempt.refused || attempt.status === 429) return "manual";
    if (!attempt.sent || attempt.status >= 400) return "invalid";

    const landing = attempt.landing ? parseUrl(attempt.landing, before.url.href) : null;
    if (landing && landing.origin !== this.origin) return "manual";
    const arrived = landing && !loginLike(landing) && landing.pathname !== before.url.pathname ? landing : null;
    // Believe the site only when something that was closed has opened.
    for (const item of this.locked.slice(0, 3)) {
      const result = await this.load(item.url);
      const { mode } = result;
      if (mode === "page") {
        this.opened = { href: item.url.href, result };
        this.locked = [item, ...this.locked.filter(other => other !== item)];
        if (arrived) this.enqueue(arrived.pathname, this.origin, 1);
        return "ok";
      }
      if (mode === "manual") return "manual";
    }
    if (this.locked.length) return "invalid";
    const after = await this.load(before.url);
    if (after.mode === "manual") return "manual";
    if (after.mode === "page") this.enqueue(after.url.pathname, this.origin, 1);
    if (arrived) this.enqueue(arrived.pathname, this.origin, 1);
    return after.mode === "page" || arrived ? "ok" : "invalid";
  }

  private async walk() {
    let first = !this.urls.size || this.entries.size === 0;
    while (!this.closed) {
      try {
        // The start page first, then the sitemap, then breadth-first through the links.
        if (this.sitemapDue && !first) { await this.sitemap(); continue; }
        first = false;
        const full = this.queue.length > 0 && this.pagesLeft <= 0;
        if (full) this.warn("pages");
        const item = full ? undefined : this.queue.shift();
        if (item) {
          if (this.signedIn || this.urls.get(item.url.href) !== "visited") {
            try { await this.visit(item); }
            catch (error) {
              if (this.closed) return;
              if (error instanceof Limit) { this.queue.unshift(item); throw error; }
              this.pagesLeft--;
              this.skip(item, "failed");
            }
          }
          if (this.state.status !== "running") return;
          continue;
        }
        if (this.sitemapDue) continue;
        if (!this.signedIn && (this.entrance || this.manualOnly)) return this.pause("required");
        return await this.end();
      } catch (error) {
        if (this.closed) return;
        if (error instanceof Limit) return this.end("requests");
        this.warn("failed");
      }
    }
  }

  private inventory(): BugHuntTarget[] {
    const entries = [...this.entries.values()].sort((a, b) => Number(b.url === this.startHref) - Number(a.url === this.startHref));
    const base = { source: "scan" as const, locator: null };
    const pages = entries.slice(0, this.max.targets).map(entry => ({ ...base, id: randomUUID(), kind: "page" as const, parentId: null,
      label: pathLabel(entry.url), url: entry.url, selected: entry.url === this.startHref }));
    // Safe addresses that were found but not opened stay available as unselected candidates.
    const rest = [...this.queue, ...this.locked].map(item => item.url.href).filter(href => !this.entries.has(href));
    for (const url of new Set(rest)) {
      if (pages.length >= this.max.targets) break;
      pages.push({ ...base, id: randomUUID(), kind: "page", parentId: null, label: pathLabel(url) + " (belum dikunjungi)", url, selected: false });
    }
    const targets: BugHuntTarget[] = [...pages];
    entries.forEach((entry, index) => {
      const page = pages[index];
      for (const child of page ? entry.children : []) {
        if (targets.length >= this.max.targets) return this.warn("inventory");
        targets.push({ ...base, ...child, id: randomUUID(), parentId: page.id, url: page.url, selected: page.selected });
      }
    });
    return targets;
  }

  async end(reason?: ScanReason) {
    if (this.closed) return;
    this.closed = true;
    this.budget.stop();
    this.wait.stop();
    this.key = undefined;
    delete this.state.publicKey;
    delete this.state.reason;
    this.stop.abort();
    if (reason) this.warn(reason);
    if (this.locked.length && !this.state.reasons.includes("manual")) this.warn("login");
    for (const [href, state] of this.urls) if (state === "queued") this.urls.set(href, "skipped");
    this.count();
    const cancelled = reason === "cancelled";
    const targets = cancelled ? [] : this.inventory();
    this.secrets.clear();
    this.held = { cookies: [], storage: [] };
    this.opened = undefined;
    this.queue = [];
    this.locked = [];
    // Closing the context destroys cookies, storage and the page itself; only then is the result visible.
    await this.context.close().catch(() => {});
    this.state.targets = targets;
    this.state.status = cancelled ? "cancelled" : "finished";
  }

  /** Single public page in the older response shape, still used by Generate Test Case. */
  async peek(): Promise<DeepScanResult | null> {
    try {
      this.budget.run();
      await this.tab.start();
      const result = await this.load(new URL(this.input.url));
      if (result.mode === "skip" || !result.view) return null;
      const url = new URL(result.url.href);
      url.search = "";
      const sections = result.view.sections.filter(section => section.locator).slice(0, 9);
      const dialogs = result.view.dialogs.slice(0, 9);
      return {
        finalUrl: url.href, hasPasswordField: result.mode === "login",
        links: result.view.links.filter(raw => "url" in pageUrl(raw, url.href, this.origin)).slice(0, 100),
        // Same neutral naming as record(): an email or token must not reach Generate Test Case.
        sections: sections.map(({ label, locator }, index) =>
          ({ label: this.neutralLabel(label, "Bagian", index), locator: locator!, url: url.href })),
        popups: dialogs.map(({ label, locator }, index) =>
          ({ label: this.neutralLabel(label, "Dialog", index), parentUrl: url.href, triggerLabel: null, triggerSelector: null, locator })),
        warnings: [],
      };
    } finally {
      await this.end("cancelled");
    }
  }
}

function pathLabel(href: string) {
  const { pathname } = new URL(href);
  try { return decodeURIComponent(pathname).slice(0, 170); } catch { return pathname.slice(0, 170); }
}
