import type { BrowserContext, Page, Route } from "playwright-core";
import { z } from "zod";
import { Limit, loginLike, parseUrl, readable, type PinnedSite, type Secrets } from "./transport";

const part = z.array(z.strictObject({ label: z.string().max(200), locator: z.string().max(480).nullable() })).max(9);
const viewSchema = z.strictObject({
  gate: z.enum(["login", "manual"]).nullable(),
  form: z.strictObject({ user: z.string(), pass: z.string(), submit: z.string(), action: z.string().max(2049) }).nullable(),
  links: z.array(z.string()).max(301),
  sections: part, dialogs: part,
  // Token-shaped values from web storage. Compared with labels in memory, never reported.
  held: z.array(z.string().max(4096)).max(200),
});
export type View = z.infer<typeof viewSchema> & { url: string; jump?: string };
export type Attempt = { sent: boolean; refused: boolean; status: number; landing?: string };

// The site's own policy is replaced: same-origin code and reads only, no frames, workers, images or plugins.
const csp = ["default-src 'none'", "script-src 'self' 'unsafe-inline' 'unsafe-eval'", "style-src 'self' 'unsafe-inline'",
  "connect-src 'self'", "form-action 'self'", "base-uri 'self'", "frame-src 'none'", "worker-src 'none'"].join("; ");
const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
async function within<T>(work: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout>;
  try {
    return await Promise.race([work, new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error("timeout")), ms); })]);
  } finally { clearTimeout(timer!); }
}

/** One tab per scan, so a session kept in sessionStorage survives from page to page. */
export class Tab {
  private page?: Page;
  private document?: { url: string; html: string };
  private jump?: string;
  private inflight = 0;
  private quietSince = 0;
  private login?: { needles: string[]; attempt: Attempt; action: URL };
  // A request cap is a scan-level stop: remember it and rethrow from open()/signIn() so walk() can end with "requests".
  private limit?: Limit;

  private takeLimit() { const limit = this.limit; this.limit = undefined; return limit; }
  private throwLimit() { const limit = this.takeLimit(); if (limit) throw limit; }

  constructor(private context: BrowserContext, private site: PinnedSite, private secrets: Secrets) {}

  async start() {
    await this.context.routeWebSocket("**/*", socket => { void socket.close(); });
    await this.context.route("**/*", async route => {
      this.inflight++;
      try { await this.handle(route); }
      catch (error) {
        if (error instanceof Limit) this.limit ??= error;
        await route.abort("aborted").catch(() => {});
      }
      finally { this.inflight--; this.quietSince = Date.now(); }
    });
    // tsx keeps helper names inside page.evaluate through this runtime hook.
    await this.context.addInitScript("globalThis.__name = fn => fn");
    this.context.on("page", page => { if (this.page && page !== this.page) void page.close().catch(() => {}); });
  }

  // Refusals use "aborted": any other code would replace the page being read with Chrome's error page.
  private async handle(route: Route) {
    const req = route.request();
    const type = req.resourceType();
    // Throws for popups and workers, which are therefore aborted.
    const main = req.frame() === this.page?.mainFrame();
    const url = parseUrl(req.url(), this.site.origin);
    if (!main || !url) return route.abort("aborted");
    if (req.method() === "POST" && this.login && ["document", "xhr", "fetch"].includes(type)) return this.submitLogin(route, url);
    // "No content" cancels a navigation and leaves the current page as it is.
    if (req.method() !== "GET") return req.isNavigationRequest() ? route.fulfill({ status: 204 }) : route.abort("aborted");
    if (this.secrets.has(decodeSafe(url.href), true)) return route.abort("aborted");
    if (req.isNavigationRequest()) {
      const doc = this.document;
      if (doc && url.href === doc.url) {
        this.document = undefined;
        return route.fulfill({ status: 200, contentType: "text/html; charset=utf-8", body: doc.html,
          headers: { "content-security-policy": csp, "referrer-policy": "no-referrer" } });
      }
      // Scripted navigation: the crawler decides whether to follow it.
      this.jump ??= url.href;
      return route.fulfill({ status: 204 });
    }
    const kind = type === "script" || type === "stylesheet" ? "asset" : type === "xhr" || type === "fetch" ? "data" : null;
    if (!kind || url.origin !== this.site.origin) return route.abort("aborted");
    let target = url;
    for (let hop = 0; hop < 3; hop++) {
      const reply = await this.site.read(target, kind, { headers: req.headers() });
      if (reply.status >= 300 && reply.status < 400 && reply.location) {
        const next = parseUrl(reply.location, target.href);
        if (!next || next.origin !== this.site.origin || this.secrets.has(decodeSafe(next.href), true)) break;
        target = next;
        continue;
      }
      return route.fulfill({ status: reply.status, contentType: reply.type || undefined, body: reply.text });
    }
    return route.abort("aborted");
  }

  // The only write of a scan: one same-origin POST that really carries the password typed by this worker.
  private async submitLogin(route: Route, url: URL) {
    const { needles, attempt, action } = this.login!;
    const req = route.request();
    const body = req.postDataBuffer()?.toString("utf8") ?? "";
    if (attempt.sent || attempt.refused || !needles.some(needle => body.includes(needle))) return route.abort("aborted");
    // Bind the write to what inspect() validated: a navigation to that form's action (same path and query),
    // or a login-like SPA request over xhr/fetch. Anything else is dropped without spending the one attempt.
    const type = req.resourceType();
    const formAction = req.isNavigationRequest() && url.pathname === action.pathname && url.search === action.search;
    const spa = (type === "xhr" || type === "fetch") && loginLike(url);
    if (!formAction && !spa) return route.abort("aborted");
    if (url.origin !== this.site.origin || /(?:regist|sign-?up|daftar|log-?out|delete|password|reset)/i.test(url.pathname)) {
      attempt.refused = true;
      return route.abort("aborted");
    }
    attempt.sent = true;
    const reply = await this.site.read(url, "login", { headers: req.headers(), body });
    attempt.status = reply.status;
    if (req.isNavigationRequest()) {
      attempt.landing = reply.location ?? "";
      return route.fulfill({ status: 200, contentType: "text/html", body: "<!doctype html>" });
    }
    return route.fulfill({ status: reply.status, contentType: reply.type || undefined, body: reply.text });
  }

  private async settle(limit: number) {
    const start = Date.now();
    this.quietSince = Math.max(this.quietSince, start);
    while (Date.now() - start < limit) {
      if (this.jump || this.page!.isClosed()) return;
      if (!this.inflight && Date.now() - this.quietSince >= 400) return;
      await sleep(50);
    }
  }

  async open(url: URL, html: string): Promise<View> {
    if (!this.page || this.page.isClosed()) {
      this.page = await this.context.newPage();
      this.page.on("dialog", dialog => { void (dialog.type() === "beforeunload" ? dialog.accept() : dialog.dismiss()).catch(() => {}); });
    }
    const page = this.page;
    this.jump = undefined;
    const plain = new URL(url.href);
    plain.hash = "";
    try {
      await page.goto("about:blank", { timeout: 5000 });
      this.jump = undefined;
      this.document = { url: plain.href, html };
      this.quietSince = Date.now();
      await page.goto(plain.href, { waitUntil: "commit", timeout: 8000 });
      // A navigation cancelled while the page is still loading can keep DOMContentLoaded from ever firing.
      const deadline = Date.now() + 8000;
      while (!this.jump && Date.now() < deadline && !(!this.inflight && Date.now() - this.quietSince > 1500) &&
          await within(page.evaluate(() => document.readyState === "loading"), 5000)) await sleep(50);
      await this.settle(6000);
      this.throwLimit();
      if (this.jump) return { gate: null, form: null, links: [], sections: [], dialogs: [], held: [], url: plain.href, jump: this.jump };
      const view = viewSchema.parse(await within(page.evaluate(inspect), 5000));
      this.throwLimit();
      return { ...view, url: page.url() };
    } catch (error) {
      // A hung or hostile page must not take the rest of the scan with it.
      this.page = undefined;
      void page.close().catch(() => {});
      throw this.takeLimit() ?? error;
    } finally {
      this.document = undefined;
    }
  }

  /** Fills the validated form of the page that is currently open and submits it once. */
  async signIn(form: NonNullable<View["form"]>, user: string, password: string): Promise<Attempt> {
    const page = this.page!;
    const attempt: Attempt = { sent: false, refused: false, status: 0 };
    // The form comes from page evaluation and is untrusted until it points at this site over HTTPS.
    const action = parseUrl(form.action, page.url());
    if (!action || action.origin !== this.site.origin) return { ...attempt, refused: true };
    const json = JSON.stringify(password).slice(1, -1);
    this.login = { attempt, needles: [password, json, new URLSearchParams({ p: password }).toString().slice(2), encodeURIComponent(password)], action };
    this.site.grantLogin(true);
    try {
      this.jump = undefined;
      await page.locator(form.user).fill(user, { timeout: 3000 });
      await page.locator(form.pass).fill(password, { timeout: 3000 });
      await page.locator(form.submit).click({ timeout: 3000, noWaitAfter: true });
      for (let waited = 0; waited < 10_000 && !attempt.status && !attempt.refused && !this.jump; waited += 50) {
        await sleep(50);
        if (waited > 2500 && !attempt.sent) break;
      }
      await this.settle(4000);
      attempt.landing ??= this.jump ?? page.url();
    } catch {
      // Playwright errors can quote the typed values, so they stop here.
    } finally {
      this.login = undefined;
      this.site.grantLogin(false);
      this.jump = undefined;
      await page.goto("about:blank", { timeout: 5000 }).catch(() => { this.page = undefined; });
    }
    this.throwLimit();
    return attempt;
  }
}

function decodeSafe(value: string) { try { return decodeURIComponent(value.replace(/\+/g, " ")); } catch { return value; } }

// Runs inside the page. Its answer is untrusted and is validated by viewSchema.
function inspect() {
  const shown = (el: Element) => el.getClientRects().length > 0 && getComputedStyle(el).visibility !== "hidden";
  const all = (selector: string) => Array.from(document.querySelectorAll(selector)).slice(0, 1500);
  const css = (el: Element) => {
    const steps: string[] = [];
    for (let node: Element | null = el; node; node = node.parentElement) {
      if (/^[A-Za-z][\w-]{0,60}$/.test(node.id) && document.querySelectorAll("#" + node.id).length === 1) {
        steps.unshift("#" + node.id);
        break;
      }
      if (!node.parentElement) { steps.unshift("html"); break; }
      steps.unshift(CSS.escape(node.localName) + ":nth-child(" + (Array.prototype.indexOf.call(node.parentElement.children, node) + 1) + ")");
    }
    return steps.join(" > ");
  };
  const text = (el: Element | null | undefined) => (el?.textContent ?? "").replace(/\s+/g, " ").trim().slice(0, 120);
  const name = (el: Element) => el.getAttribute("aria-label")?.trim().slice(0, 120) ||
    text(document.getElementById(el.getAttribute("aria-labelledby")?.split(" ")[0] ?? "")) ||
    (/^(?:BUTTON|A)$/.test(el.tagName) ? text(el) : text(el.querySelector("h1,h2,h3,h4,legend"))) || el.id.slice(0, 120);
  const describe = (elements: Element[]) => elements.slice(0, 9).map(el => {
    const locator = css(el);
    return { label: name(el), locator: locator.length <= 480 ? locator : null };
  });

  const loginPath = /(?:^|[/._-])(?:log-?in|sign-?in|masuk|auth|oauth2?|sso)(?:$|[/._-])/i.test(location.pathname + location.hash);
  const inputs = all("input").filter((el): el is HTMLInputElement => el instanceof HTMLInputElement && shown(el) && !el.disabled);
  const passwords = inputs.filter(el => el.type === "password");
  const otp = inputs.some(el => el.autocomplete === "one-time-code" || /(?:^|[_-])(?:otp|totp|mfa|2fa)/i.test(el.name + " " + el.id));
  const captcha = !!document.querySelector('[data-sitekey],.g-recaptcha,.h-captcha,.cf-turnstile,iframe[src*="captcha" i],' +
    'iframe[src*="challenges.cloudflare" i],script[src*="captcha" i],script[src*="turnstile" i],input[name*="captcha" i]');
  const register = /(?:^|[/._-])(?:register|registrasi|sign-?up|daftar|join|reset|forgot)/i;
  let gate: "login" | "manual" | null = null;
  let form: { user: string; pass: string; submit: string; action: string } | null = null;
  const pass = passwords[0];
  if (otp) gate = "manual";
  else if (pass && passwords.length === 1 && pass.autocomplete !== "new-password" && !register.test(location.pathname)) {
    const owner = pass.form;
    const action = owner && new URL(owner.getAttribute("action") || location.href, location.href);
    const fields = owner ? Array.from(owner.elements).filter(shown) : [];
    const users = fields.filter((el): el is HTMLInputElement => el instanceof HTMLInputElement && ["text", "email", "tel"].includes(el.type) && !el.disabled);
    const submit = fields.find((el): el is HTMLButtonElement | HTMLInputElement =>
      (el instanceof HTMLButtonElement || el instanceof HTMLInputElement) && el.type === "submit" && !el.hasAttribute("formaction") && !el.hasAttribute("formmethod"));
    const known = fields.every(el => el === pass || el === users[0] || el instanceof HTMLButtonElement || el instanceof HTMLFieldSetElement ||
      el instanceof HTMLInputElement && ["submit", "button", "checkbox"].includes(el.type));
    if (submit && /\b(?:register|sign ?up|daftar|create account|buat akun)\b/i.test(text(submit) + " " + submit.value)) gate = null;
    else if (!captcha && action && action.origin === location.origin && action.protocol === "https:" && action.href.length <= 2048 &&
        !register.test(action.pathname) && users.length === 1 && submit && known) {
      gate = "login";
      form = { user: css(users[0]), pass: css(pass), submit: css(submit), action: action.href };
    } else gate = "manual";
  } else if (!pass && loginPath) {
    const step = inputs.some(el => el.autocomplete.includes("username") || el.type === "email");
    const sso = all("a,button").some(el => /(?:sign in|log ?in|continue|masuk|login|lanjut\w*) (?:with|dengan|via)|\bsso\b/i.test(text(el)));
    if (step || sso) gate = "manual";
  }

  const stored: string[] = [];
  for (const area of ["localStorage", "sessionStorage"] as const) {
    try { for (const value of Object.values(window[area])) stored.push(...(String(value).slice(0, 20000).match(/[\w.-]{12,4096}/g) ?? [])); } catch { /* blocked storage holds nothing */ }
  }

  return {
    gate, form,
    held: stored.filter(value => /\d/.test(value)).slice(0, 200),
    links: all("a[href]").filter(el => shown(el) && !el.hasAttribute("download"))
      .map(el => (el instanceof HTMLAnchorElement ? el.href : "").slice(0, 2049)).filter(Boolean).slice(0, 301),
    sections: describe(all("section,main,article,aside,[role=region]").filter(shown)),
    // Closed dialogs count too; nothing is clicked to open them.
    dialogs: describe(all("dialog,[role=dialog],[role=alertdialog],[aria-haspopup=dialog],[popovertarget],[data-bs-toggle=modal],[data-modal-target],[data-dialog-target]")),
  };
}
