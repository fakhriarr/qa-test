import { test } from "node:test";
import assert from "node:assert/strict";
import { Readable } from "node:stream";
import { brotliCompressSync, deflateSync, gzipSync } from "node:zlib";
import {
  DISCOVERY_BODY_LIMIT,
  DISCOVERY_MAX_REDIRECTS,
  DISCOVERY_TIMEOUT_MS,
  discoverLinks,
  fetchPublicText,
  parseSitemapUrls,
  readBoundedStream,
  type PublicFetchDeps,
} from "../src/server/discovery";
import { buildReadOnlyInventory } from "../src/server/bug-hunt-persistence";

test("Fast Scan constants relax size, timeout, and redirect bounds safely", () => {
  assert.equal(DISCOVERY_BODY_LIMIT, 2 * 1024 * 1024);
  assert.equal(DISCOVERY_TIMEOUT_MS, 10_000);
  assert.equal(DISCOVERY_MAX_REDIRECTS, 3);
});

test("readBoundedStream decompresses gzip, deflate, br, and identity while blocking zip bombs", async () => {
  const sample = "<!doctype html><html><body><a href='/ok'>OK</a></body></html>";
  const buf = Buffer.from(sample, "utf8");

  assert.equal(await readBoundedStream(Readable.from([buf]), "identity", 1024), sample);
  assert.equal(await readBoundedStream(Readable.from([gzipSync(buf)]), "gzip", 1024), sample);
  assert.equal(await readBoundedStream(Readable.from([deflateSync(buf)]), "deflate", 1024), sample);
  assert.equal(await readBoundedStream(Readable.from([brotliCompressSync(buf)]), "br", 1024), sample);

  // Unknown encoding rejected
  await assert.rejects(
    readBoundedStream(Readable.from([buf]), "zstd", 1024),
    { code: "DISCOVERY_UNAVAILABLE" },
  );

  // Zip bomb: tiny compressed payload expanding beyond maxBytes must be rejected
  const bomb = gzipSync(Buffer.alloc(50_000, "a"));
  assert.ok(bomb.length < 512);
  await assert.rejects(
    readBoundedStream(Readable.from([bomb]), "gzip", 4096),
    { code: "DISCOVERY_UNAVAILABLE" },
  );
});

test("fetchPublicText follows up to 3 public HTTPS redirects and validates every hop", async () => {
  const resolvedHosts: string[] = [];
  const deps: PublicFetchDeps = {
    resolveIp: async hostname => {
      resolvedHosts.push(hostname);
      return "93.184.216.34";
    },
    fetchOne: async url => {
      if (url.href === "https://app.acme.org/") return { kind: "redirect", location: "https://www.acme.org/" };
      if (url.href === "https://www.acme.org/") return { kind: "redirect", location: "/id" };
      if (url.href === "https://www.acme.org/id") return { kind: "body", text: "<html><body>OK</body></html>" };
      throw new Error("unexpected url " + url.href);
    },
  };

  const result = await fetchPublicText("https://app.acme.org/", {
    accept: "text/html",
    contentTypePattern: /^text\/html/i,
    maxBytes: 1024,
    timeoutMs: 2000,
    deps,
  });
  assert.equal(result.url.href, "https://www.acme.org/id");
  assert.equal(result.text, "<html><body>OK</body></html>");
  assert.deepEqual(resolvedHosts, ["app.acme.org", "www.acme.org", "www.acme.org"]);
});

test("fetchPublicText blocks SSRF redirects, loops, and >3 hops", async () => {
  const baseOpts = {
    accept: "text/html",
    contentTypePattern: /^text\/html/i,
    maxBytes: 1024,
    timeoutMs: 2000,
  };

  // Redirect to private/local host blocked
  await assert.rejects(
    fetchPublicText("https://app.acme.org/", {
      ...baseOpts,
      deps: {
        resolveIp: async () => "93.184.216.34",
        fetchOne: async () => ({ kind: "redirect", location: "https://metadata.internal/latest" }),
      },
    }),
    { code: "DISCOVERY_TARGET_DENIED" },
  );

  // Redirect to HTTP downgrade blocked
  await assert.rejects(
    fetchPublicText("https://app.acme.org/", {
      ...baseOpts,
      deps: {
        resolveIp: async () => "93.184.216.34",
        fetchOne: async () => ({ kind: "redirect", location: "http://app.acme.org/" }),
      },
    }),
    { code: "DISCOVERY_TARGET_DENIED" },
  );

  // Redirect loop blocked
  await assert.rejects(
    fetchPublicText("https://app.acme.org/a", {
      ...baseOpts,
      deps: {
        resolveIp: async () => "93.184.216.34",
        fetchOne: async url => ({ kind: "redirect", location: url.pathname === "/a" ? "/b" : "/a" }),
      },
    }),
    { code: "DISCOVERY_UNAVAILABLE" },
  );

  // More than 3 redirects blocked
  let hop = 0;
  await assert.rejects(
    fetchPublicText("https://app.acme.org/0", {
      ...baseOpts,
      deps: {
        resolveIp: async () => "93.184.216.34",
        fetchOne: async () => ({ kind: "redirect", location: `/${++hop}` }),
      },
    }),
    { code: "DISCOVERY_UNAVAILABLE" },
  );
});

test("parseSitemapUrls and discoverLinks merge same-origin sitemap pages cleanly", async () => {
  const xml = `<?xml version="1.0" encoding="UTF-8"?>
  <urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
    <url><loc>https://app.acme.org/</loc></url>
    <url><loc>https://app.acme.org/pricing</loc></url>
    <url><loc><![CDATA[https://app.acme.org/docs]]></loc></url>
    <url><loc>https://other.acme.org/secret</loc></url>
    <url><loc>https://app.acme.org/search?q=1</loc></url>
  </urlset>`;

  assert.deepEqual(parseSitemapUrls(xml, new URL("https://app.acme.org/")), [
    "https://app.acme.org/pricing",
    "https://app.acme.org/docs",
  ]);

  const links = await discoverLinks("https://app.acme.org/", {
    resolveIp: async () => "93.184.216.34",
    fetchOne: async url => {
      if (url.pathname === "/") return { kind: "body", text: '<html><body><a href="/about">About</a></body></html>' };
      if (url.pathname === "/sitemap.xml") return { kind: "body", text: xml };
      throw new Error("unexpected " + url.href);
    },
  });
  assert.deepEqual(links, [
    "https://app.acme.org/about",
    "https://app.acme.org/pricing",
    "https://app.acme.org/docs",
  ]);
});

test("buildReadOnlyInventory detects static popups/dialogs/popovers and merges sitemap URLs", () => {
  const html = `<!doctype html><html><body>
    <a href="/#features">Features</a>
    <section id="features"></section>
    <button aria-haspopup="dialog" id="open-login" aria-label="Buka Login">Login</button>
    <button popovertarget="help-popover" title="Bantuan">?</button>
    <div id="help-popover" popover aria-label="Panel Bantuan">Help</div>
    <button data-bs-toggle="modal" data-bs-target="#promo-modal" aria-label="Lihat Promo">Promo</button>
    <dialog id="cookie-dialog" aria-label="Pengaturan Cookie"></dialog>
    <div role="dialog" aria-modal="true" id="newsletter-modal" aria-label="Newsletter"></div>
  </body></html>`;

  const scan = buildReadOnlyInventory(
    html,
    new URL("https://app.acme.org/"),
    null,
    1,
    ["https://app.acme.org/pricing", "https://other.acme.org/blocked"],
  );

  const pages = scan.targets.filter(t => t.kind === "page").map(t => t.url);
  assert.deepEqual(pages, ["https://app.acme.org/", "https://app.acme.org/pricing"]);

  const popups = scan.targets.filter(t => t.kind === "popup_trigger").map(t => ({ label: t.label, locator: t.locator }));
  assert.deepEqual(popups, [
    { label: "Buka Login", locator: "#open-login" },
    { label: "Bantuan", locator: "#help-popover" },
    { label: "Lihat Promo", locator: "#promo-modal" },
    { label: "Pengaturan Cookie", locator: "#cookie-dialog" },
    { label: "Newsletter", locator: "#newsletter-modal" },
  ]);
});
