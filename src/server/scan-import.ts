import "./only";
import { randomUUID } from "node:crypto";
import type { SupabaseClient } from "@supabase/supabase-js";
import { scanImportSchema } from "../contracts/bug-hunt";
import { scopeUrl } from "../contracts/requests";
import { createPublicClient } from "./auth";
import { boundedBytes, trustedHost } from "./boundary";
import { readConfig, readScanImportToken, type AppConfig } from "./config";
import { databaseFault } from "./database-errors";
import { assert, Fault } from "./errors";
import type { DispatchScanImportSnapshot } from "./webhook";

const TABLE = "qa_bug_hunt_scan_imports";
const IMPORT_BODY_LIMIT = 256 * 1024;

// The bookmarklet runs on the target page (cross-origin), so reflect its HTTPS origin
// instead of a wildcard; no credentials are needed because the import token guards writes.
function corsHeaders(request: Request): Headers {
  const headers = new Headers({
    "Cache-Control": "no-store",
    Vary: "Origin",
    "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
    "Access-Control-Allow-Headers": "content-type, x-qa-import-token",
    "Access-Control-Max-Age": "86400",
  });
  const origin = request.headers.get("origin");
  if (origin && /^https:\/\/\S+$/.test(origin)) headers.set("Access-Control-Allow-Origin", origin);
  return headers;
}

// Served at GET /api/v1/scan-import. Mirrors the Deep Scan worker extraction (visible links,
// id'd sections, open dialogs, dialog-ish triggers) from the real laptop DOM. No click probes.
export function bookmarkletScript(config: AppConfig, token: string | null): string {
  return String.raw`(function () {
  var ENDPOINT = ${JSON.stringify(config.origin + "/api/v1/scan-import")};
  var TOKEN = ${JSON.stringify(token ?? "")};
  function toast(message, good) {
    var old = document.getElementById("qa-scan-import-toast");
    if (old && old.parentNode) old.parentNode.removeChild(old);
    var el = document.createElement("div");
    el.id = "qa-scan-import-toast";
    el.textContent = message;
    el.setAttribute("style", "position:fixed;right:16px;bottom:16px;z-index:99999;max-width:340px;padding:10px 14px;border-radius:10px;font:13px/1.45 system-ui,-apple-system,sans-serif;color:#fff;box-shadow:0 4px 14px rgba(0,0,0,0.25);background:" + (good ? "#166534" : "#991b1b"));
    document.body.appendChild(el);
    setTimeout(function () { if (el.parentNode) el.parentNode.removeChild(el); }, 7000);
  }
  var baseHref = location.href.split("#")[0];
  if (/just a moment/i.test(document.title || "") || document.getElementById("challenge-platform") || document.getElementById("challenge-form")) {
    toast("Halaman masih diverifikasi Cloudflare. Tunggu verifikasi selesai, lalu klik bookmarklet ini lagi.", false);
    return;
  }
  var startUrl = baseHref;
  try { var u0 = new URL(baseHref); u0.hash = ""; u0.search = ""; startUrl = u0.href; } catch (e) {}
  var origin = location.origin;
  var links = [], seenLink = {}, sections = [], seenSection = {}, popups = [], seenPopup = {};
  function isVisible(el) {
    var s = getComputedStyle(el);
    if (s.display === "none" || s.visibility === "hidden" || s.opacity === "0") return false;
    var r = el.getBoundingClientRect();
    return r.width > 0 && r.height > 0;
  }
  function clean(value) { return (value || "").trim().replace(/\s+/g, " ").slice(0, 120); }
  function validId(value) { return /^[A-Za-z_][A-Za-z0-9_-]{0,100}$/.test(value); }
  document.querySelectorAll("a[href]").forEach(function (a) {
    if (links.length >= 100) return;
    if (!isVisible(a) || a.hasAttribute("download")) return;
    var raw = (a.getAttribute("href") || "").trim();
    if (!raw || raw === "#" || /^(javascript:|mailto:|tel:)/i.test(raw)) return;
    try {
      var u = new URL(raw, baseHref);
      if (u.origin !== origin) return;
      if (u.href === baseHref || u.href === baseHref + "#") return;
      if (!u.hash) u.hash = "";
      if (!seenLink[u.href]) { seenLink[u.href] = 1; links.push(u.href); }
    } catch (e) {}
  });
  document.querySelectorAll("section[id], main[id], article[id], [data-section][id]").forEach(function (el) {
    if (sections.length >= 30) return;
    var id = (el.getAttribute("id") || "").trim();
    if (!id || !validId(id) || seenSection[id]) return;
    seenSection[id] = 1;
    var heading = el.querySelector("h1, h2, h3");
    var label = clean(el.getAttribute("aria-label") || (heading && heading.textContent) || id);
    sections.push({ label: label || id, locator: "#" + id, url: baseHref + "#" + id });
    var anchor = baseHref + "#" + id;
    if (links.length < 100 && !seenLink[anchor]) { seenLink[anchor] = 1; links.push(anchor); }
  });
  function addPopup(label, locator) {
    if (popups.length >= 30) return;
    var key = (locator || label).toLowerCase();
    if (seenPopup[key]) return;
    seenPopup[key] = 1;
    popups.push({ label: label, parentUrl: baseHref, triggerLabel: null, triggerSelector: null, locator: locator });
  }
  // Dialogs/modals: open ones as before; closed ones (hidden until triggered) count when they
  // carry content (form/heading/label/id) — e.g. a "Contact Us" form modal on the page.
  document.querySelectorAll("dialog, [role='dialog'], [aria-modal='true']").forEach(function (el) {
    var open = el.tagName === "DIALOG" ? el.hasAttribute("open") : isVisible(el);
    var id = (el.getAttribute("id") || "").trim();
    var heading = el.querySelector("h1, h2, h3, [role='heading']");
    var form = el.querySelector("form");
    if (!open && !heading && !form && !el.getAttribute("aria-label")) return;
    var label = clean(el.getAttribute("aria-label") || (heading && heading.textContent)
      || (form && form.getAttribute("aria-label")) || id || (open ? "Popup awal" : "Dialog tertutup"));
    addPopup(label || (open ? "Popup awal" : "Dialog tertutup"), id && validId(id) ? "#" + id : null);
  });
  // Triggers: no risky-word filter — the bookmarklet never clicks, so a "Contact Us" trigger
  // is a candidate like any other.
  document.querySelectorAll("button, [role='button'], [aria-haspopup], [popovertarget], [data-bs-toggle='modal'], [data-bs-toggle='offcanvas']").forEach(function (el) {
    if (popups.length >= 30 || !isVisible(el)) return;
    if (el.closest("form") && (el.getAttribute("type") || "").toLowerCase() === "submit") return;
    var text = clean(el.getAttribute("aria-label") || el.textContent || el.getAttribute("title"));
    if (!el.hasAttribute("aria-haspopup") && !el.hasAttribute("popovertarget") && !el.hasAttribute("aria-controls") && !el.hasAttribute("data-bs-toggle")) return;
    var id = (el.getAttribute("id") || "").trim();
    var ref = (el.getAttribute("popovertarget") || el.getAttribute("data-bs-target") || el.getAttribute("aria-controls") || el.getAttribute("data-modal-target") || "").replace(/^#/, "");
    var locator = id && validId(id) ? "#" + id : (ref && validId(ref) ? "#" + ref : null);
    addPopup(text || id || "Pemicu dialog", locator);
  });
  function cleanLen(value, max) { return (value || "").trim().replace(/\s+/g, " ").slice(0, max); }
  function fieldLabel(el) {
    var aria = cleanLen(el.getAttribute("aria-label"), 160);
    if (aria) return aria;
    var id = (el.getAttribute("id") || "").trim();
    if (id && validId(id)) {
      var lbl = document.querySelector("label[for='" + id + "']");
      if (lbl) { var t = cleanLen(lbl.textContent, 160); if (t) return t; }
    }
    var parentLabel = el.closest("label");
    if (parentLabel) { var pt = cleanLen(parentLabel.textContent, 160); if (pt) return pt; }
    return null;
  }
  var metaEl = document.querySelector("meta[name='description']");
  var headings = [], seenHeading = {};
  document.querySelectorAll("h1, h2, h3, h4, h5, h6").forEach(function (h) {
    if (headings.length >= 40) return;
    var inDlg = h.closest("dialog, [role='dialog'], [aria-modal='true']");
    if (!inDlg && !isVisible(h)) return;
    var txt = cleanLen(h.textContent, 200);
    var lvl = Number(h.tagName.slice(1)) || 1;
    if (!txt || seenHeading[lvl + ":" + txt]) return;
    seenHeading[lvl + ":" + txt] = 1;
    headings.push({ level: lvl, text: txt });
  });
  var buttons = [], seenBtn = {};
  document.querySelectorAll("button, [role='button'], input[type='submit'], input[type='button']").forEach(function (b) {
    if (buttons.length >= 40) return;
    var inDlg = b.closest("dialog, [role='dialog'], [aria-modal='true']");
    if (!inDlg && !isVisible(b)) return;
    var txt = cleanLen(b.getAttribute("aria-label") || b.textContent || b.getAttribute("value") || b.getAttribute("title"), 120);
    if (!txt || seenBtn[txt]) return;
    seenBtn[txt] = 1;
    buttons.push(txt);
  });
  var forms = [];
  document.querySelectorAll("form").forEach(function (f) {
    if (forms.length >= 10) return;
    var dlg = f.closest("dialog, [role='dialog'], [aria-modal='true']");
    var dlgId = dlg ? (dlg.getAttribute("id") || "").trim() : "";
    var fId = (f.getAttribute("id") || "").trim();
    var h = f.querySelector("h1, h2, h3, h4") || (dlg && dlg.querySelector("h1, h2, h3, h4"));
    var fLabel = cleanLen(f.getAttribute("aria-label") || (h && h.textContent) || fId, 160) || null;
    var fields = [];
    // Never read input values (no PII/secrets); only structural field metadata.
    f.querySelectorAll("input:not([type='hidden']), textarea, select").forEach(function (el) {
      if (fields.length >= 25) return;
      var tag = el.tagName.toLowerCase();
      var type = tag === "input" ? cleanLen((el.getAttribute("type") || "text").toLowerCase(), 40) : tag;
      if (type === "submit" || type === "button" || type === "reset") return;
      var field = {
        name: cleanLen(el.getAttribute("name") || el.getAttribute("id"), 120) || null,
        type: type || "text",
        label: fieldLabel(el),
        placeholder: cleanLen(el.getAttribute("placeholder"), 160) || null,
        required: el.hasAttribute("required") || el.getAttribute("aria-required") === "true"
      };
      if (tag === "select") {
        var opts = [], seenOpt = {};
        el.querySelectorAll("option").forEach(function (opt) {
          if (opts.length >= 50) return;
          if (opt.disabled && !(opt.getAttribute("value") || "").trim()) return;
          var ot = cleanLen(opt.textContent || opt.getAttribute("label") || opt.getAttribute("value"), 120);
          if (ot && !seenOpt[ot]) { seenOpt[ot] = 1; opts.push(ot); }
        });
        field.options = opts;
      }
      fields.push(field);
    });
    var submitLabels = [], seenSub = {};
    f.querySelectorAll("button[type='submit'], button:not([type]), input[type='submit']").forEach(function (sb) {
      if (submitLabels.length >= 5) return;
      var st = cleanLen(sb.getAttribute("aria-label") || sb.textContent || sb.getAttribute("value"), 120);
      if (st && !seenSub[st]) { seenSub[st] = 1; submitLabels.push(st); }
    });
    forms.push({
      id: fId && validId(fId) ? fId : null,
      label: fLabel,
      inDialog: dlgId && validId(dlgId) ? "#" + dlgId : null,
      fields: fields,
      submitLabels: submitLabels
    });
  });
  var textBlocks = [], seenBlock = {};
  document.querySelectorAll("p, li, blockquote, figcaption").forEach(function (el) {
    if (textBlocks.length >= 30) return;
    if (el.closest("nav, script, style, noscript, #qa-scan-import-toast")) return;
    var inDlg = el.closest("dialog, [role='dialog'], [aria-modal='true']");
    if (!inDlg && !isVisible(el)) return;
    var txt = cleanLen(el.textContent, 400);
    if (txt.length < 15 || seenBlock[txt]) return;
    seenBlock[txt] = 1;
    textBlocks.push(txt);
  });
  var payload = {
    startUrl: startUrl,
    finalUrl: baseHref,
    links: links.slice(0, 100),
    sections: sections,
    popups: popups,
    warnings: ["Diimpor dari DOM browser nyata melalui bookmarklet QA (tanpa probe klik)."],
    pageSummary: {
      title: cleanLen(document.title, 200),
      metaDescription: metaEl ? (cleanLen(metaEl.getAttribute("content"), 400) || null) : null,
      lang: cleanLen(document.documentElement.getAttribute("lang"), 32) || null,
      headings: headings,
      buttons: buttons,
      forms: forms,
      textBlocks: textBlocks
    }
  };
  toast("Mengirim inventaris halaman ke QA Dashboard…", true);
  fetch(ENDPOINT, {
    method: "POST",
    headers: { "content-type": "application/json", "x-qa-import-token": TOKEN },
    body: JSON.stringify(payload)
  }).then(function (response) {
    return response.json().then(
      function (data) { return { ok: response.ok, data: data }; },
      function () { return { ok: response.ok, data: null }; }
    );
  }).then(function (res) {
    if (res.ok && res.data && res.data.imported) {
      toast("Terkirim ke QA Dashboard: " + res.data.links + " link, " + res.data.sections + " section, " + res.data.popups + " popup. Buka dashboard, lalu klik \"Scan target\" lagi.", true);
    } else {
      toast("Gagal mengimpor: " + ((res.data && res.data.error && res.data.error.message) || "respons tidak dikenal.") + " Lihat console untuk detail.", false);
    }
  }).catch(function () {
    toast("Gagal terhubung ke QA Dashboard. Periksa jaringan atau CSP halaman, lalu klik lagi.", false);
  });
})();`;
}

export async function handleScanImport(request: Request): Promise<Response> {
  const cors = corsHeaders(request);
  const requestId = randomUUID();
  const base: Record<string, string> = { ...Object.fromEntries(cors), "X-Request-Id": requestId };
  const reply = (value: unknown, status = 200) => Response.json(value, { status, headers: base });
  try {
    const config = readConfig();
    trustedHost(request, config.origin);
    const url = new URL(request.url);
    assert(!url.search, 400, "INVALID_REQUEST", "Parameter query tidak didukung.");
    if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: base });
    if (request.method === "GET") {
      return new Response(bookmarkletScript(config, readScanImportToken()), {
        status: 200, headers: { ...base, "Content-Type": "application/javascript; charset=utf-8" },
      });
    }
    if (request.method !== "POST") throw new Fault(405, "METHOD_NOT_ALLOWED", "Method tidak diizinkan.");
    const token = readScanImportToken();
    assert(token, 503, "SCAN_IMPORT_UNCONFIGURED", "Token import bookmarklet belum dikonfigurasi. Hubungi operator.");
    assert(request.headers.get("x-qa-import-token") === token, 401, "UNAUTHORIZED_IMPORT", "Token import tidak valid.");
    const contentType = request.headers.get("content-type") ?? "";
    assert(/^application\/json(?:\s*;|\s*$)/i.test(contentType), 415, "JSON_REQUIRED", "Content-Type harus application/json.");
    const raw = await boundedBytes(request, IMPORT_BODY_LIMIT);
    let json: unknown;
    try { json = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(raw)); }
    catch { throw new Fault(400, "INVALID_JSON", "JSON tidak valid."); }
    const result = scanImportSchema.safeParse(json);
    assert(result.success, 400, "INVALID_REQUEST", "Field, tipe, atau batas nilai tidak sesuai kontrak.");
    const input = result.data, importedAt = new Date().toISOString();
    const { error } = await createPublicClient(config).from(TABLE).upsert({
      start_url: input.startUrl, final_url: input.finalUrl, payload: input, imported_at: importedAt,
    }, { onConflict: "start_url" });
    if (error) throw databaseFault(error);
    return reply({
      imported: true, startUrl: input.startUrl,
      links: input.links.length, sections: input.sections.length, popups: input.popups.length,
      importedAt,
    });
  } catch (error) {
    const fault = error instanceof Fault ? error
      : new Fault(503, "SERVICE_UNAVAILABLE", "Layanan belum dapat dijangkau. Muat ulang sebelum mencoba lagi.");
    return reply({ error: { code: fault.code, message: fault.message, requestId } }, fault.status);
  }
}

function canonicalImportKey(raw: string): string | null {
  try {
    const u = new URL(raw);
    u.hash = "";
    u.search = "";
    return u.href;
  } catch {
    return null;
  }
}

const HASH_ID_LOCATOR = /^#[A-Za-z_][A-Za-z0-9_-]{0,100}$/;

// Flat URL candidates for the Generate Test Case flow: reuses the bookmarklet import
// inventory (same table and key as the Bug Hunt scan) so Cloudflare-challenged targets
// and one-page sites populate scope candidates (main URL + links + popup anchors)
// without a server-side fetch.
export async function readScanImportLinks(client: SupabaseClient, startUrl: string): Promise<string[] | null> {
  const key = canonicalImportKey(startUrl);
  if (!key) return null;
  const { data, error } = await client.from(TABLE).select("payload").eq("start_url", key).maybeSingle();
  if (error) throw databaseFault(error);
  if (!data) return null;
  const parsed = scanImportSchema.safeParse(data.payload);
  if (!parsed.success) return null;
  const origin = new URL(key).origin;
  const candidates = new Set<string>();
  const add = (candidate: string) => {
    if (candidates.size >= 100) return;
    try {
      if (new URL(candidate).origin === origin && scopeUrl.safeParse(candidate).success) candidates.add(candidate);
    } catch { /* ignore invalid candidate */ }
  };
  add(key);
  for (const link of parsed.data.links) add(link);
  for (const popup of parsed.data.popups) {
    if (!popup.locator || !HASH_ID_LOCATOR.test(popup.locator)) continue;
    const base = canonicalImportKey(popup.parentUrl);
    if (!base) continue;
    add(base + popup.locator);
  }
  return [...candidates];
}

const SNAPSHOT_MAX_BYTES = 20 * 1024;
const SNAPSHOT_NOTE =
  "Ringkasan DOM asli yang diimpor dari browser pengguna (bookmarklet QA). Gunakan data ini sebagai referensi penyusunan test case jika halaman target terhalang Cloudflare/anti-bot dari server; jangan melewati challenge anti-bot, dan tandai kriteria yang membutuhkan observasi visual/responsive live secara jujur.";

// Compact DOM snapshot attached to Generate Test Case webhook dispatches so QA agents
// can author grounded test cases even when Cloudflare blocks direct server access.
export async function readScanImportSnapshot(
  client: SupabaseClient,
  startUrl: string,
): Promise<DispatchScanImportSnapshot | undefined> {
  const key = canonicalImportKey(startUrl);
  if (!key) return undefined;
  const { data, error } = await client.from(TABLE).select("payload,imported_at").eq("start_url", key).maybeSingle();
  if (error) throw databaseFault(error);
  if (!data) return undefined;
  const parsed = scanImportSchema.safeParse(data.payload);
  if (!parsed.success) return undefined;
  const imported = parsed.data;
  const origin = new URL(key).origin;
  const links = imported.links.filter(link => {
    try { return new URL(link).origin === origin; } catch { return false; }
  }).slice(0, 40);
  const snapshot: DispatchScanImportSnapshot = {
    source: "browser-bookmarklet",
    importedAt: String(data.imported_at ?? ""),
    startUrl: imported.startUrl,
    finalUrl: imported.finalUrl,
    note: SNAPSHOT_NOTE,
    links,
    sections: imported.sections.slice(0, 25),
    popups: imported.popups.slice(0, 20).map(({ label, locator, parentUrl }) => ({ label, locator, parentUrl })),
    ...(imported.pageSummary ? {
      pageSummary: {
        ...imported.pageSummary,
        headings: [...imported.pageSummary.headings],
        buttons: [...imported.pageSummary.buttons],
        forms: imported.pageSummary.forms.map(form => ({
          ...form,
          fields: form.fields.map(field => ({ ...field, ...(field.options ? { options: [...field.options] } : {}) })),
          submitLabels: [...form.submitLabels],
        })),
        textBlocks: [...imported.pageSummary.textBlocks],
      },
    } : {}),
  };
  // Keep well under WEBHOOK_MAX_BODY_BYTES (64 KiB) by trimming lower-priority copy first.
  while (Buffer.byteLength(JSON.stringify(snapshot), "utf8") > SNAPSHOT_MAX_BYTES) {
    if (snapshot.pageSummary && snapshot.pageSummary.textBlocks.length > 0) {
      snapshot.pageSummary.textBlocks.pop();
    } else if (snapshot.pageSummary && snapshot.pageSummary.buttons.length > 10) {
      snapshot.pageSummary.buttons.pop();
    } else if (snapshot.pageSummary && snapshot.pageSummary.headings.length > 10) {
      snapshot.pageSummary.headings.pop();
    } else if (snapshot.links.length > 10) {
      snapshot.links.pop();
    } else {
      const longSelect = snapshot.pageSummary?.forms.flatMap(f => f.fields).find(f => (f.options?.length ?? 0) > 15);
      if (longSelect?.options) longSelect.options.pop();
      else break;
    }
  }
  return snapshot;
}