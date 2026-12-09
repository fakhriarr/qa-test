import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { SupabaseClient } from "@supabase/supabase-js";
import { scanImportSchema } from "../src/contracts/bug-hunt";
import { ScanImportHint } from "../src/components/bug-hunt-scan-import";
import { handleScanImport, readScanImportLinks, readScanImportSnapshot } from "../src/server/scan-import";
import { buildOpenBotDispatchRequest } from "../src/server/webhook";
import { BugHuntPersistentStore } from "../src/server/bug-hunt-persistence";
import type { DeepScanResult } from "../src/server/discovery";

const origin = "https://dashboard.example.com";
const token = "test-import-token-123456";
const startUrl = "https://target.example.com/";
const scope = { revision: 2, origin: "https://target.example.com", startUrl };
const draftId = randomUUID();
const owner = randomUUID();
const payload = {
  startUrl, finalUrl: startUrl,
  links: [startUrl + "halaman-a", startUrl + "halaman-b"],
  sections: [{ label: "Hero", locator: "#hero", url: startUrl + "#hero" }],
  popups: [{ label: "Kontak", parentUrl: startUrl, triggerLabel: null, triggerSelector: null, locator: "#kontak" }],
  warnings: ["Diimpor dari bookmarklet."],
};

function setEnv(values: Record<string, string | undefined>) {
  const old = new Map(Object.keys(values).map(key => [key, process.env[key]]));
  for (const [key, value] of Object.entries(values)) {
    if (value === undefined) delete process.env[key]; else process.env[key] = value;
  }
  return () => { for (const [key, value] of old) { if (value === undefined) delete process.env[key]; else process.env[key] = value; } };
}
const configuredEnv = (value?: string) => ({
  NEXT_PUBLIC_SUPABASE_URL: "https://db.example.com",
  NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY: "sb_publishable_testkey",
  QA_APP_ORIGIN: origin,
  QA_SCAN_IMPORT_TOKEN: value,
});
function importRequest(method: string, headers: Record<string, string>, body?: string) {
  return new Request(origin + "/api/v1/scan-import", {
    method, headers: { host: new URL(origin).host, origin: "https://target.example.com", ...headers }, body,
  });
}

test("scanImportSchema accepts the bookmarklet payload shape and rejects drift", () => {
  assert.ok(scanImportSchema.safeParse(payload).success);
  assert.ok(!scanImportSchema.safeParse({ ...payload, startUrl: startUrl + "?utm=x" }).success);
  assert.ok(!scanImportSchema.safeParse({ ...payload, extra: 1 }).success);
  assert.ok(!scanImportSchema.safeParse({ ...payload, links: Array.from({ length: 101 }, (_, i) => `${startUrl}${i}`) }).success);
  assert.ok(!scanImportSchema.safeParse({ ...payload, sections: [{ label: "", locator: null, url: startUrl }] }).success);
  assert.ok(!scanImportSchema.safeParse({ ...payload, popups: [{ label: "Kontak", parentUrl: "not a url" }] }).success);
});

test("POST stores a validated import, reflects CORS and answers with counts", async t => {
  t.after(setEnv(configuredEnv(token)));
  const requests: Array<{ url: string; init?: RequestInit }> = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (input, init) => {
    requests.push({ url: String(input), init });
    return Response.json([], { status: 201 });
  };
  t.after(() => { globalThis.fetch = realFetch; });
  const response = await handleScanImport(importRequest("POST", {
    "content-type": "application/json", "x-qa-import-token": token,
  }, JSON.stringify(payload)));
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("access-control-allow-origin"), "https://target.example.com");
  const body = await response.json();
  assert.equal(body.imported, true);
  assert.equal(body.startUrl, startUrl);
  assert.equal(body.links, 2);
  assert.equal(body.sections, 1);
  assert.equal(body.popups, 1);
  assert.ok(Date.parse(body.importedAt) > 0);
  assert.equal(requests.length, 1);
  assert.ok(requests[0].url.includes("/rest/v1/qa_bug_hunt_scan_imports"));
  assert.ok(requests[0].url.includes("on_conflict=start_url"));
  assert.equal(requests[0].init?.method, "POST");
  const sentHeaders = requests[0].init?.headers;
  const prefer = sentHeaders instanceof Headers ? sentHeaders.get("prefer") ?? "" : JSON.stringify(sentHeaders ?? "");
  assert.match(prefer, /merge-duplicates/);
  assert.ok(String(requests[0].init?.body).includes('"start_url":"https://target.example.com/"'));
});

test("POST enforces token, content type, JSON, contract and body limit", async t => {
  t.after(setEnv(configuredEnv(token)));
  const json = { "content-type": "application/json", "x-qa-import-token": token };
  const status = (headers: Record<string, string>, body?: string) =>
    handleScanImport(importRequest("POST", headers, body)).then(response => response.status);
  assert.equal(await status({ "content-type": "application/json" }, "{}"), 401);
  assert.equal(await status({ ...json, "x-qa-import-token": "wrong" }, "{}"), 401);
  assert.equal(await status({ "x-qa-import-token": token }, "{}"), 415);
  assert.equal(await status(json, "{oops"), 400);
  assert.equal(await status(json, JSON.stringify({ ...payload, links: 5 })), 400);
  const huge = JSON.stringify({ ...payload, links: Array.from({ length: 100 }, (_, i) => `${startUrl}p${i}`.padEnd(3000, "x")) });
  assert.ok(Buffer.byteLength(huge) > 256 * 1024);
  const tooLarge = await handleScanImport(importRequest("POST", json, huge));
  assert.equal(tooLarge.status, 413);
  assert.equal((await tooLarge.json()).error.code, "BODY_TOO_LARGE");
});

test("GET serves the bookmarklet script and machine routes reject wrong host, method and query", async t => {
  t.after(setEnv(configuredEnv(token)));
  const get = await handleScanImport(importRequest("GET", {}));
  assert.equal(get.status, 200);
  assert.match(get.headers.get("content-type") ?? "", /^application\/javascript/);
  const script = await get.text();
  assert.ok(script.includes(origin + "/api/v1/scan-import"));
  assert.ok(script.includes(token));
  assert.ok(script.includes("querySelectorAll"));
  assert.ok(script.includes("qa-scan-import-toast"));
  // Closed-dialog rule (form modals like "Contact Us") and no risky-word filter (bookmarklet never clicks).
  assert.ok(script.includes("dialog, [role='dialog'], [aria-modal='true']"));
  assert.ok(!script.includes("risky.test"));
  assert.doesNotThrow(() => new Function(script));
  const hostMismatch = new Request(origin + "/api/v1/scan-import", { headers: { host: "other.example.com" } });
  assert.equal((await handleScanImport(hostMismatch)).status, 403);
  assert.equal(await handleScanImport(importRequest("PUT", {})).then(response => response.status), 405);
  const withQuery = new Request(origin + "/api/v1/scan-import?x=1", { headers: { host: new URL(origin).host } });
  assert.equal((await handleScanImport(withQuery)).status, 400);
  const preflight = await handleScanImport(importRequest("OPTIONS", { origin: "https://staging.gcbexchange.com" }));
  assert.equal(preflight.status, 204);
  assert.equal(preflight.headers.get("access-control-allow-origin"), "https://staging.gcbexchange.com");
  assert.match(preflight.headers.get("access-control-allow-headers") ?? "", /x-qa-import-token/);
});

test("GET still serves the script and POST degrades while the token is unconfigured", async t => {
  t.after(setEnv(configuredEnv(undefined)));
  const get = await handleScanImport(importRequest("GET", {}));
  assert.equal(get.status, 200);
  assert.ok((await get.text()).includes('TOKEN = ""'));
  const post = await handleScanImport(importRequest("POST", { "content-type": "application/json", "x-qa-import-token": "x" }, "{}"));
  assert.equal(post.status, 503);
  assert.equal((await post.json()).error.code, "SCAN_IMPORT_UNCONFIGURED");
});

function clientWith(scopeRows: unknown[], row: { payload: unknown; imported_at: string } | null, error: { code?: string; message?: string } | null = null) {
  let index = 0;
  const rpc = async (name: string, args: unknown) => {
    assert.equal(name, "qa_bug_hunt_scan_scope");
    assert.deepEqual(args, { p_id: draftId, p_revision: 2 });
    const data = scopeRows[index++];
    if (data instanceof Error) return { error: { code: "PT422", message: data.message } };
    return { data };
  };
  const from = (table: string) => {
    assert.equal(table, "qa_bug_hunt_scan_imports");
    return {
      select: (_columns: string) => ({
        eq: (_column: string, _value: string) => ({ maybeSingle: async () => ({ data: row, error }) }),
      }),
    };
  };
  return { rpc, from } as unknown as SupabaseClient;
}

test("default table reader feeds scan when a valid import row exists", async t => {
  t.after(setEnv(configuredEnv(token)));
  const store = new BugHuntPersistentStore(
    clientWith([scope, scope], { payload, imported_at: "2026-12-08T00:00:00.000Z" }, null),
  );
  const scan = await store.scan(owner, draftId, 2);
  assert.equal(scan.revision, 2);
  assert.ok(scan.targets.some(target => target.kind === "page" && target.url === startUrl + "halaman-a"));
  assert.ok(scan.targets.some(target => target.kind === "section" && target.label === "Hero"));
  assert.ok(scan.targets.some(target => target.kind === "popup_trigger" && target.locator === "#kontak"));
  assert.ok(scan.warnings.some(warning => warning.includes("2026-12-08T00:00:00.000Z")));
});

test("bookmarklet import wins over server fetches, falls through on origin mismatch, conflict and bad row", async t => {
  t.after(setEnv(configuredEnv(token)));
  const calls: string[] = [];
  const imported: DeepScanResult = {
    finalUrl: startUrl,
    links: [startUrl + "halaman-a", startUrl + "halaman-b"],
    sections: [{ label: "Hero", locator: "#hero", url: startUrl + "#hero" }],
    popups: [{ label: "Kontak", parentUrl: startUrl, triggerLabel: null, triggerSelector: null, locator: "#kontak" }],
    warnings: ["fixture import"],
  };
  const readHtml = async (target: string) => {
    calls.push("html:" + target);
    return { url: new URL(target), html: "<a href='/x'>x</a>" };
  };
  const readSitemap = async () => { calls.push("sitemap"); return []; };
  const runDeepScan = async (url: string) => { calls.push("deep:" + url); return null; };

  const withImport = new BugHuntPersistentStore(clientWith([scope, scope], null), readHtml, readSitemap, runDeepScan,
    async url => { calls.push("import:" + url); return imported; });
  const scan = await withImport.scan(owner, draftId, 2);
  assert.deepEqual(calls, ["import:" + startUrl]);
  assert.ok(scan.targets.some(target => target.kind === "page" && target.url === startUrl + "halaman-a"));
  assert.ok(scan.warnings.some(warning => warning.includes("fixture import")));

  calls.length = 0;
  const mismatched = new BugHuntPersistentStore(clientWith([scope, scope], null), readHtml, readSitemap, runDeepScan,
    async () => ({ ...imported, finalUrl: "https://other.example.com/" }));
  const fallback = await mismatched.scan(owner, draftId, 2);
  assert.deepEqual(calls, ["html:" + startUrl, "sitemap"]);
  assert.ok(fallback.targets.some(target => target.label === "/x"));

  calls.length = 0;
  const conflict = new BugHuntPersistentStore(clientWith([scope, { ...scope, revision: 3 }], null),
    readHtml, readSitemap, runDeepScan, async url => { calls.push("import:" + url); return imported; });
  await assert.rejects(conflict.scan(owner, draftId, 2), { code: "REVISION_CONFLICT" });
  assert.deepEqual(calls, ["import:" + startUrl]);

  // Default transport: an invalid stored payload must degrade to null (fallback fetch), never throw.
  calls.length = 0;
  const badRow = new BugHuntPersistentStore(clientWith([scope], { payload: { links: "bukan-array" }, imported_at: "x" }));
  await assert.rejects(badRow.scan(owner, draftId, 2), { code: "SCAN_UNAVAILABLE" });
});

test("ScanImportHint renders the draggable bookmarklet link with a surviving javascript: href", () => {
  const href = "javascript:void((function(){var s=document.createElement('script');s.src='https://target.example.com/api/v1/scan-import';document.body.appendChild(s)})())";
  const html = renderToStaticMarkup(createElement(ScanImportHint, { href }));
  assert.ok(html.includes("QA Scan Import"));
  assert.ok(html.includes("draggable"));
  assert.ok(html.includes("javascript:void((function()"));
  assert.ok(!html.includes("React has blocked"));
  assert.ok(html.includes("bookmark bar"));
});

test("readScanImportLinks includes main URL, same-origin links and popup anchors", async t => {
  t.after(setEnv(configuredEnv(token)));
  const row = {
    payload: {
      ...payload,
      links: [...payload.links, "https://other.example.com/x"],
      popups: [
        ...payload.popups,
        { label: "Tanpa locator", parentUrl: startUrl, triggerLabel: null, triggerSelector: null, locator: null },
        { label: "Cross origin", parentUrl: "https://other.example.com/", triggerLabel: null, triggerSelector: null, locator: "#x" },
      ],
    },
  };
  const expected = [startUrl, ...payload.links, startUrl + "#kontak"];
  const seen: string[] = [];
  const clientFrom = (data: { payload: unknown } | null) => ({
    from: (table: string) => {
      assert.equal(table, "qa_bug_hunt_scan_imports");
      return {
        select: (_columns: string) => ({
          eq: (_column: string, value: string) => {
            seen.push(value);
            return { maybeSingle: async () => ({ data, error: null }) };
          },
        }),
      };
    },
  });
  assert.deepEqual(await readScanImportLinks(clientFrom(row) as unknown as SupabaseClient, startUrl), expected);
  // Request wizard accepts URLs without a trailing slash or with query params; canonicalize to match start_url.
  assert.deepEqual(await readScanImportLinks(clientFrom(row) as unknown as SupabaseClient, startUrl.replace(/\/$/, "")), expected);
  assert.deepEqual(await readScanImportLinks(clientFrom(row) as unknown as SupabaseClient, "https://TARGET.EXAMPLE.COM/?ref=wizard"), expected);
  assert.deepEqual(seen, [startUrl, startUrl, startUrl]);

  // One-page site with 0 links and 1 popup still produces main URL + popup anchor.
  const onePage = clientFrom({
    payload: {
      ...payload,
      links: [],
      sections: [],
      popups: [{ label: "Send Inquiry", parentUrl: startUrl, triggerLabel: null, triggerSelector: null, locator: "#inquiry-dialog" }],
    },
  });
  assert.deepEqual(await readScanImportLinks(onePage as unknown as SupabaseClient, startUrl), [startUrl, startUrl + "#inquiry-dialog"]);

  assert.equal(await readScanImportLinks(clientFrom(null) as unknown as SupabaseClient, startUrl), null);
  const bad = clientFrom({ payload: { links: "bukan-array" } });
  assert.equal(await readScanImportLinks(bad as unknown as SupabaseClient, startUrl), null);
});

test("readScanImportSnapshot includes pageSummary, enforces size budget, and attaches to webhook dispatch", async t => {
  t.after(setEnv(configuredEnv(token)));
  const pageSummary = {
    title: "Next8 Solution",
    metaDescription: "Corporate landing page",
    lang: "en",
    headings: [{ level: 1, text: "Next8 Solution" }, { level: 2, text: "Send Inquiry" }],
    buttons: ["Contact Us", "Send"],
    forms: [{
      id: "inquiry-form",
      label: "Send Inquiry",
      inDialog: "#inquiry-dialog",
      fields: [
        { name: "name", type: "text", label: "Full Name", placeholder: "Your name", required: true },
        { name: "email", type: "email", label: "Email", placeholder: "you@example.com", required: true },
        { name: "topic", type: "select", label: "Topic", placeholder: null, required: true, options: ["General Inquiry", "Partnership", "Support"] },
      ],
      submitLabels: ["Send Inquiry"],
    }],
    textBlocks: Array.from({ length: 30 }, (_, i) => `Paragraph ${i}: ` + "x".repeat(380)),
  };
  assert.ok(scanImportSchema.safeParse({ ...payload, pageSummary }).success);

  const clientFrom = (data: { payload: unknown; imported_at?: string } | null) => ({
    from: () => ({
      select: () => ({
        eq: () => ({ maybeSingle: async () => ({ data, error: null }) }),
      }),
    }),
  });

  const snap = await readScanImportSnapshot(
    clientFrom({ payload: { ...payload, pageSummary }, imported_at: "2026-12-08T10:30:00.000Z" }) as unknown as SupabaseClient,
    startUrl.replace(/\/$/, ""),
  );
  assert.ok(snap);
  assert.equal(snap.source, "browser-bookmarklet");
  assert.equal(snap.pageSummary?.title, "Next8 Solution");
  assert.equal(snap.pageSummary?.forms[0]?.inDialog, "#inquiry-dialog");
  assert.equal(snap.pageSummary?.forms[0]?.fields.length, 3);
  assert.deepEqual(snap.pageSummary?.forms[0]?.fields[2]?.options, ["General Inquiry", "Partnership", "Support"]);
  assert.ok(Buffer.byteLength(JSON.stringify(snap), "utf8") <= 20 * 1024);

  // Legacy row without pageSummary still produces a valid snapshot.
  const legacy = await readScanImportSnapshot(
    clientFrom({ payload, imported_at: "2026-12-08T10:00:00.000Z" }) as unknown as SupabaseClient,
    startUrl,
  );
  assert.ok(legacy);
  assert.equal(legacy.pageSummary, undefined);

  // Webhook dispatch includes request.scanImportSnapshot when provided.
  const dispatched = buildOpenBotDispatchRequest({
    appOrigin: origin,
    webhookConfig: {
      webhookUrl: "https://webhook.example.com/hook",
      webhookSecret: "whsec_test_secret_1234567890",
      callbackKeyMaterial: Buffer.from("0123456789abcdef0123456789abcdef"),
    },
    job: {
      schemaVersion: 1, jobId: randomUUID(), executionId: randomUUID(), mode: "simulation",
      targetUrl: startUrl, scope: "request", acceptanceCriteria: ["Form inquiry valid"],
      deliverables: ["summary", "checks", "findings"], version: 1,
      deliveryStatus: "not_sent", executionStatus: "not_started",
      lastError: null, result: null, leaseExpiresAt: null,
      createdAt: "2026-12-08T10:30:00.000Z", updatedAt: "2026-12-08T10:30:00.000Z",
    },
    callbackToken: "tok_test",
    requestDetails: {
      environment: "production", accessRequiresLogin: false, accessNotes: "",
      scopeUrls: [startUrl, startUrl + "#inquiry-dialog"],
      suggestions: "", prohibitions: "Jangan kirim form",
      securityPolicy: "defensive_only",
      deliverables: [],
      scanImportSnapshot: snap,
    },
  });
  assert.equal(dispatched.payload.data.request?.scanImportSnapshot?.pageSummary?.title, "Next8 Solution");
  assert.deepEqual(
    dispatched.payload.data.request?.scanImportSnapshot?.pageSummary?.forms[0]?.fields[2]?.options,
    ["General Inquiry", "Partnership", "Support"],
  );
  assert.ok(dispatched.bodyBytes.byteLength < 65536);
});