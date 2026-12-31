import assert from "node:assert/strict";
import { createHmac, createPublicKey, publicEncrypt, randomUUID } from "node:crypto";
import type { AddressInfo } from "node:net";
import { after, before, describe, test } from "node:test";
import type { Browser } from "playwright-core";
import { isPartial, scanCommand, type ScanRequest, type ScanUpdate, scanUpdate } from "../src/contracts/hunt-scan";
import type { BugHuntScan, BugHuntTarget } from "../src/contracts/bug-hunt";
import type { BugHuntPersistentStore } from "../src/server/bug-hunt-persistence";
import { callDeepScanWorker, readDeepScanConfig } from "../src/server/discovery";
import { deepScan, mergeImported } from "../src/server/hunt-scan";
import { postScanWithRetry } from "../src/server/scan-retry";
import { Fault } from "../src/server/errors";
import type { Limits } from "../scripts/deep-scan/crawl";
import { ScanJobs } from "../scripts/deep-scan/jobs";
import { createWorkerServer, launchBrowser } from "../scripts/deep-scan/server";
import { pageUrl, publicConnection, readable, Secrets, tokenLike } from "../scripts/deep-scan/transport";
import { account, origin, password, startSite, wrong } from "./fixtures/deep-scan-site";

const reads = (path: string) => readable(new URL(path, origin));
const chrome = { skip: process.env.QA_TEST_CHROMIUM !== "1" && "Set QA_TEST_CHROMIUM=1 with Chrome and OpenSSL available", concurrency: true };

test("scope: only same-origin, read-like page addresses become candidates", () => {
  const skip = (raw: string) => { const result = pageUrl(raw, origin, origin); return "skip" in result ? result.skip : result.url.href; };
  assert.equal(skip("/about#team"), origin + "/about");
  assert.equal(skip("/produk/caf%C3%A9"), origin + "/produk/caf%C3%A9");
  for (const raw of ["http://fixture.acme.org/", "https://127.0.0.1/", "//external.acme.org/", "https://user:pw@fixture.acme.org/", "javascript:alert(1)"]) assert.equal(skip(raw), "external");
  for (const raw of ["/logout", "/sign-out", "/orders/delete/2", "/deleteOrder", "/user/hapus", "/a%2flogout", "/%256cogout"]) assert.equal(skip(raw), "unsafe");
  assert.equal(skip("/list?page=2"), "query");
  assert.equal(skip("/a.pdf"), "type");
  for (const path of ["/api/x?action=delete", "/x?_method=delete", "/api/logout", "/x?do=reset+password"]) assert.equal(reads(path), false);
  for (const path of ["/updates", "/payment-methods", "/api/orders?status=open"]) assert.equal(reads(path), true);
});

test("secrets: recognised in text without being stored, ordinary identifiers stay usable", () => {
  const secrets = new Secrets();
  secrets.add(password, true);
  secrets.add("admin", false);
  assert.ok(secrets.has("Halo " + password + "!") && secrets.has("Panel ADMIN") && !secrets.has("/admin", true));
  assert.ok(!JSON.stringify(secrets).includes(password));
  assert.ok(tokenLike("eyJhbGciOiJIUzI1") && tokenLike("aB3".repeat(12)) && tokenLike("0f".repeat(16)));
  assert.ok(!tokenLike(randomUUID()) && !tokenLike("cara-mengatur-lingkungan-produksi-2026"));
});

test("contract: plain credentials and private hosts are rejected before any work starts", async () => {
  assert.equal(scanCommand.safeParse({ action: "resume", revision: 1, scanId: randomUUID(), user: account, password }).success, false);
  await assert.rejects(publicConnection("https://localhost", AbortSignal.timeout(3000)));
  assert.ok(readDeepScanConfig({ QA_DEEP_SCAN_URL: "http://127.0.0.1:9443", QA_DEEP_SCAN_SECRET: "x" }));
  assert.equal(readDeepScanConfig({ QA_DEEP_SCAN_URL: "http://worker.acme.org", QA_DEEP_SCAN_SECRET: "x" }), null);
  assert.equal(isPartial(["unsafe", "query", "type", "imported"]), false);
  assert.equal(isPartial(["unsafe", "pages"]), true);
});

const target = (url: string, extra: Partial<BugHuntTarget> = {}): BugHuntTarget =>
  ({ id: randomUUID(), kind: "page", parentId: null, label: url, url, locator: null, source: "scan", selected: false, ...extra });

test("import: bookmarklet candidates join the scan result once, under the right page", () => {
  const page = target(origin + "/"), mine = target(origin + "/"), extra = target(origin + "/sso-only");
  const update: ScanUpdate = { scanId: randomUUID(), revision: 1, status: "finished", stats: { discovered: 1, visited: 1, skipped: 0 }, reasons: [], targets: [page] };
  const imported: BugHuntScan = { scanId: randomUUID(), revision: 1, partial: true, warnings: [],
    targets: [mine, extra, target(origin + "/", { kind: "section", label: "Hero", parentId: mine.id })] };
  const merged = scanUpdate.parse(mergeImported(update, imported));
  assert.deepEqual(merged.targets.map(item => item.url), [page.url, extra.url, page.url]);
  assert.equal(merged.targets[2].parentId, page.id);
  assert.deepEqual(merged.reasons, ["imported"]);
  assert.equal(mergeImported(merged, imported).targets.length, 3);
});

test("api: an unreachable worker falls back to the quick scan and says so", async () => {
  const saved = { ...process.env };
  Object.assign(process.env, { QA_DEEP_SCAN_URL: "http://127.0.0.1:9", QA_DEEP_SCAN_SECRET: "s".repeat(32) });
  try {
    const quick: BugHuntScan = { scanId: randomUUID(), revision: 1, partial: true, warnings: [], targets: [target(origin + "/")] };
    const store = { scanScope: async () => ({ revision: 1, origin, startUrl: origin + "/" }), scan: async () => quick } as unknown as BugHuntPersistentStore;
    const command = { action: "begin" as const, scanId: randomUUID(), revision: 1 };
    const result = scanUpdate.parse(await deepScan(store, "owner", "draft", command));
    assert.deepEqual([result.status, result.reasons, result.targets.length], ["finished", ["fallback"], 1]);
    await assert.rejects(deepScan(store, "owner", "draft", { ...command, action: "poll" }), { code: "SCAN_UNAVAILABLE" });
  } finally {
    process.env = saved;
  }
});

test("scan retry: one retry for transient 5xx/network, never for resume or 4xx", async () => {
  let calls = 0;
  const recovered = await postScanWithRetry(async () => {
    calls++;
    return calls === 1 ? new Response("", { status: 503 }) : Response.json({ ok: true });
  }, { command: { action: "begin" } }, 0);
  assert.equal(recovered.status, 200);
  assert.equal(calls, 2, "first failure is retried once");

  calls = 0;
  const twice = await postScanWithRetry(async () => { calls++; return new Response("", { status: 502 }); }, { command: { action: "poll" } }, 0);
  assert.equal(twice.status, 502);
  assert.equal(calls, 2, "two failures return the last 5xx");

  calls = 0;
  for (const status of [400, 403, 409, 410, 422, 429]) {
    const response = await postScanWithRetry(async () => { calls++; return new Response("", { status }); }, { command: { action: "finish" } }, 0);
    assert.equal(response.status, status);
  }
  assert.equal(calls, 6, "4xx answers are never retried");

  calls = 0;
  await assert.rejects(postScanWithRetry(async () => { calls++; throw new Error("network"); }, { command: { action: "begin" } }, 0));
  assert.equal(calls, 2, "network error is retried once then surfaced");

  calls = 0;
  const resume = await postScanWithRetry(async () => { calls++; return new Response("", { status: 503 }); }, { command: { action: "resume" } }, 0);
  assert.equal(resume.status, 503);
  assert.equal(calls, 1, "resume (credential envelope) is never retried");
});

test("deep scan quota: two active sessions per owner, then 429 SCAN_BUSY; other owners still begin", async t => {
  const saved = { ...process.env };
  Object.assign(process.env, { QA_DEEP_SCAN_URL: "http://127.0.0.1:9", QA_DEEP_SCAN_SECRET: "s".repeat(32) });
  t.after(() => { process.env = saved; });
  t.mock.method(globalThis, "fetch", async (_url: unknown, init?: RequestInit) => {
    const { command } = JSON.parse(String(init?.body)) as { command: { scanId: string; revision: number } };
    return Response.json({ scanId: command.scanId, revision: command.revision, status: "running",
      stats: { discovered: 0, visited: 0, skipped: 0 }, reasons: [], targets: [] });
  });
  const store = { scanScope: async () => ({ revision: 1, origin, startUrl: origin + "/" }) } as unknown as BugHuntPersistentStore;
  const owner = "quota-" + randomUUID(), other = "quota-" + randomUUID();
  const ids = [randomUUID(), randomUUID(), randomUUID()];
  const begin = (who: string, scanId: string) => deepScan(store, who, "draft", { action: "begin", revision: 1, scanId });
  await begin(owner, ids[0]);
  await begin(owner, ids[1]);
  await assert.rejects(begin(owner, ids[2]), (error: Fault) => error.status === 429 && error.code === "SCAN_BUSY");
  await begin(other, ids[2]);
  await deepScan(store, owner, "draft", { action: "cancel", revision: 1, scanId: ids[0] });
  await begin(owner, ids[2]);
});

describe("Deep Scan in real Chrome against a local HTTPS site", chrome, () => {
  let browser: Browser, site: Awaited<ReturnType<typeof startSite>>;
  const open: ScanJobs[] = [];
  before(async () => { [browser, site] = await Promise.all([launchBrowser(process.env.QA_TEST_CHROME_PATH), startSite()]); });
  after(async () => {
    await Promise.all(open.map(jobs => jobs.shutdown()));
    assert.equal(browser.contexts().length, 0, "every isolated context is closed");
    assert.deepEqual(site.leaks, [], "nothing left Chrome outside the transport");
    // Across all scans: the login endpoints are the only thing that was ever written to.
    const writes = site.log.filter(line => !line.startsWith("GET "));
    assert.ok(writes.length > 0 && writes.every(line => line === "POST /session" || line === "POST /api/login"), writes.join());
    assert.ok(!site.log.some(line => /logout|delete|mutate|evil/i.test(line)));
    assert.ok(!site.log.some(line => [password, wrong, account].some(value => decodeURIComponent(line).includes(value))));
    await browser.close();
    site.close();
  });

  function worker(limits?: Partial<Limits>, idle?: number) {
    const jobs = new ScanJobs(browser, { connect: async () => ({ address: "127.0.0.1", port: site.port, ca: site.ca }), limits, idle });
    open.push(jobs);
    return jobs;
  }

  function scan(path: string, jobs = worker()) {
    const scanId = randomUUID(), seen: ScanUpdate[] = [];
    const run = async (command: ScanRequest["command"], scope = "a".repeat(64)) => {
      const update = scanUpdate.parse(await jobs.execute({ scope, url: origin + path, command }));
      seen.push(update);
      return update;
    };
    const plain = (action: "begin" | "poll" | "cancel" | "finish") => run({ action, scanId, revision: 1 });
    const settled = async () => {
      for (let n = 0; n < 900; n++) {
        const update = await plain("poll");
        if (update.status !== "running") return update;
        await new Promise(resolve => setTimeout(resolve, 50));
      }
      throw new Error("Scan did not settle");
    };
    return {
      seen, run, plain, settled, scanId,
      begin: async () => { await plain("begin"); return settled(); },
      login: async (update: ScanUpdate, pass = password) => {
        const key = createPublicKey({ key: Buffer.from(update.publicKey!, "base64"), format: "der", type: "spki" });
        const envelope = publicEncrypt({ key, oaepHash: "sha256" }, Buffer.from(JSON.stringify({ user: account, password: pass }))).toString("base64");
        await run({ action: "resume", scanId, revision: 1, envelope });
        await assert.rejects(run({ action: "resume", scanId, revision: 1, envelope }), "an envelope opens once");
        return settled();
      },
    };
  }
  const pages = (update: ScanUpdate) => update.targets.filter(item => item.kind === "page" && !item.label.includes("belum dikunjungi")).map(item => new URL(item.url).pathname).sort();
  const clean = (seen: ScanUpdate[]) => {
    const text = JSON.stringify(seen);
    for (const value of [password, JSON.stringify(password).slice(1, -1), encodeURIComponent(password), wrong, account, "csrf-1", "aB3aB3", ...site.secrets()]) {
      assert.ok(!text.includes(value), "no credential, cookie or token in any response");
    }
  };

  test("public pages first, wrong login, right login, then the private pages of the same scan", async () => {
    const job = scan("/");
    const wall = await job.begin();
    assert.equal(wall.status, "login");
    assert.equal(wall.reason, "required");
    // Script-rendered links, a stylesheet-hidden link, a sitemap index and a page that only talks about SSO.
    assert.equal(wall.stats.visited, 4);
    assert.ok(!site.log.includes("GET /tersembunyi"));
    assert.ok(!site.log.includes("GET /private/orders"));
    await assert.rejects(job.run({ action: "poll", scanId: job.scanId, revision: 1 }, "b".repeat(64)), "another owner cannot see it");

    const again = await job.login(wall, wrong);
    assert.deepEqual([again.status, again.reason], ["login", "invalid"]);
    assert.notEqual(again.publicKey, wall.publicKey);

    const done = await job.login(again);
    assert.equal(done.status, "finished");
    assert.equal(done.scanId, wall.scanId);
    assert.deepEqual(pages(done), ["/", "/about", "/docs", "/from-map", "/private", "/private/orders", "/private/orders/7"]);
    assert.equal(done.stats.visited, 7);
    assert.equal(done.stats.discovered, done.stats.visited + done.stats.skipped);
    for (const reason of ["unsafe", "query", "type", "access"] as const) assert.ok(done.reasons.includes(reason), reason);
    assert.ok(!done.reasons.includes("expired"), "a page closed to this account is not an expired session");
    const inside = done.targets.find(item => item.kind === "page" && item.url === origin + "/private")!;
    const children = done.targets.filter(item => item.parentId === inside.id);
    assert.deepEqual(children.map(item => item.label), ["Dasbor", "Bagian 2", "Bagian 3", "Bagian 4", "Pesanan baru"]);
    assert.equal(children.at(-1)!.locator, "#new-order");
    assert.ok(done.targets.some(item => item.label === "Hubungi kami" && item.kind === "popup_trigger"));
    assert.ok(done.targets.filter(item => item.selected).every(item => item.url === origin + "/"));
    clean(job.seen);
  });

  test("a JavaScript login keeps its token in the isolated tab and reads data with GET only", async () => {
    const job = scan("/spa");
    const wall = await job.begin();
    assert.equal(wall.status, "login");
    const again = await job.login(wall, wrong);
    assert.equal(again.reason, "invalid");
    const done = await job.login(again);
    assert.equal(done.status, "finished");
    for (const path of ["/spa", "/spa/a", "/spa/b"]) assert.ok(pages(done).includes(path), path);
    assert.ok(done.targets.some(item => item.label === "Data /spa/a"));
    assert.ok(done.targets.some(item => item.label === "Bagian 2"), "a heading that shows the token gets a neutral name");
    clean(job.seen);
  });

  test("an expired session pauses the scan, and a second login continues it", async () => {
    const job = scan("/private/expire");
    const wall = await job.begin();
    const expired = await job.login(wall);
    assert.deepEqual([expired.status, expired.reason], ["login", "expired"]);
    const done = await job.login(expired);
    assert.equal(done.status, "finished");
    assert.ok(done.reasons.includes("expired"));
    assert.ok(pages(done).includes("/private/after"));
    clean(job.seen);
  });

  test("OTP, CAPTCHA, SSO and foreign form actions ask for a manual login and never offer a key", async () => {
    await Promise.all(["/otp", "/captcha", "/sso", "/elsewhere"].map(async path => {
      const job = scan(path);
      const paused = await job.begin();
      assert.deepEqual([paused.status, paused.publicKey], ["manual", undefined], path);
      const done = await job.plain("finish");
      assert.equal(done.status, "finished");
      assert.ok(done.reasons.includes("manual"));
    }));
  });

  test("a sign-up form is an ordinary page, not a login", async () => {
    const done = await scan("/signup").begin();
    assert.equal(done.status, "finished");
  });

  test("three failed logins stop further attempts", async () => {
    const job = scan("/private");
    let update = await job.begin();
    for (let n = 0; n < 3; n++) update = await job.login(update, wrong);
    assert.deepEqual([update.status, update.reason, update.publicKey], ["manual", "attempts", undefined]);
    clean(job.seen);
  });

  test("partial results name the concrete limit", async () => {
    const [many, deep, slow, denied, hang, skipped] = await Promise.all([
      scan("/many/", worker({ pages: 3 })).begin(), scan("/deep/", worker({ depth: 2 })).begin(),
      scan("/many/", worker({ duration: 1800 })).begin(), scan("/denied").begin(), scan("/hang").begin(),
      (async () => { const job = scan("/private"); await job.begin(); return job.plain("finish"); })(),
    ]);
    assert.ok(many.reasons.includes("pages") && many.stats.visited === 3 && many.stats.skipped > 0);
    assert.ok(many.targets.some(item => item.label.includes("belum dikunjungi") && !item.selected));
    assert.ok(deep.reasons.includes("depth") && slow.reasons.includes("duration"));
    // The start page is refused; the two sitemap pages are still read.
    assert.deepEqual([denied.reasons, denied.stats], [["access"], { discovered: 3, visited: 2, skipped: 1 }]);
    assert.ok(hang.reasons.includes("failed") && hang.stats.visited === 2);
    assert.ok(skipped.reasons.includes("login"));
    for (const update of [many, deep, slow, denied, hang, skipped]) assert.ok(isPartial(update.reasons));
  });

  test("cancelling, abandoning or waiting too long closes the session", async () => {
    const cancelled = scan("/private");
    await cancelled.begin();
    assert.deepEqual([(await cancelled.plain("cancel")).status, (await cancelled.plain("poll").catch(error => error.status))], ["cancelled", 410]);
    const abandoned = scan("/private", worker(undefined, 1500));
    await abandoned.begin();
    await new Promise(resolve => setTimeout(resolve, 3200));
    await assert.rejects(abandoned.plain("poll").then(update => { if (update.reasons.includes("idle")) throw new Error("idle"); }));
    const waited = scan("/private", worker({ loginWait: 300 }));
    await waited.begin();
    await new Promise(resolve => setTimeout(resolve, 600));
    assert.ok((await waited.plain("poll")).reasons.includes("waited"));
  });

  test("assets whose URL looks like an action are never fetched, real assets still load", async () => {
    const done = await scan("/assets").begin();
    assert.equal(done.status, "finished");
    assert.ok(site.log.includes("GET /app.css") && site.log.includes("GET /app.js"), "real assets still load");
    assert.ok(!site.log.some(line => /GET \/(?:logout|delete\/1)/.test(line)), site.log.join("|"));
  });

  test("a script POST that carries the password is not the login; the validated form still is", async () => {
    const job = scan("/leak");
    const wall = await job.begin();
    assert.equal(wall.status, "login");
    const done = await job.login(wall);
    assert.equal(done.status, "finished");
    assert.ok(pages(done).includes("/private"));
    assert.ok(site.log.includes("POST /session"), "the form action is submitted");
    assert.ok(!site.log.some(line => /^POST \/(?:collect|leak)/.test(line)), site.log.join("|"));
    clean(job.seen);
  });

  test("peek hides headings that show an email or a token", async () => {
    const deep = await worker().peek(origin + "/peek");
    assert.ok(deep);
    assert.deepEqual(deep.sections.map(section => section.label), ["Publik", "Bagian 2", "Bagian 3", "Normal"]);
  });

  test("the request cap ends the scan with the requests reason", async () => {
    const limited = await scan("/", worker({ requests: 2 })).begin();
    assert.equal(limited.status, "finished");
    assert.ok(limited.reasons.includes("requests"), limited.reasons.join("|"));
  });

  test("a repeated begin returns the same session instead of 409", async () => {
    const job = scan("/private");
    const first = await job.plain("begin");
    const again = await job.plain("begin");
    assert.deepEqual([again.scanId, again.revision], [first.scanId, 1]);
    assert.ok(!["finished", "cancelled"].includes(again.status), again.status);
    await job.plain("cancel");
  });

  test("signed HTTP worker: the dashboard code path, replay protection and the older request shape", async t => {
    const secret = "k".repeat(40), saved = { ...process.env };
    const output: string[] = [];
    const write = process.stdout.write, writeError = process.stderr.write;
    const server = createWorkerServer(worker(), secret);
    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
    t.after(() => { process.env = saved; server.closeAllConnections(); server.close(); });
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    Object.assign(process.env, { QA_DEEP_SCAN_URL: url, QA_DEEP_SCAN_SECRET: secret });
    const store = { scanScope: async () => ({ revision: 1, origin, startUrl: origin + "/private" }), importedInventory: async () => null } as unknown as BugHuntPersistentStore;
    const job = { scanId: randomUUID(), revision: 1 };
    const until = async () => {
      for (;;) {
        const update = await deepScan(store, "owner", "draft", { ...job, action: "poll" });
        if (update.status !== "running") return update;
        await new Promise(resolve => setTimeout(resolve, 100));
      }
    };
    // Record and pass on: swallowing it would also hide the reports of parallel tests.
    const tap = (original: typeof write) => function (this: unknown, ...args: Parameters<typeof write>) {
      output.push(String(args[0]));
      return original.apply(process.stdout, args);
    } as typeof write;
    process.stdout.write = tap(write.bind(process.stdout));
    process.stderr.write = tap(writeError.bind(process.stderr));
    let done: ScanUpdate;
    try {
      await deepScan(store, "owner", "draft", { ...job, action: "begin" });
      const wall = await until();
      const key = createPublicKey({ key: Buffer.from(wall.publicKey!, "base64"), format: "der", type: "spki" });
      const envelope = publicEncrypt({ key, oaepHash: "sha256" }, Buffer.from(JSON.stringify({ user: account, password }))).toString("base64");
      await deepScan(store, "owner", "draft", { ...job, action: "resume", envelope });
      done = await until();
    } finally {
      process.stdout.write = write;
      process.stderr.write = writeError;
    }
    assert.ok(pages(done).includes("/private/orders"));
    assert.ok(![password, account].some(value => output.join("").includes(value)), "nothing is logged");
    await assert.rejects(deepScan(store, "someone-else", "draft", { ...job, action: "poll" }), { code: "SCAN_EXPIRED" });

    const send = (body: string, key = secret) => {
      const ts = String(Math.floor(Date.now() / 1000));
      return fetch(url + "/v1/deep-scan", { method: "POST", body, headers: { "content-type": "application/json", "x-qa-deepscan-timestamp": ts,
        "x-qa-deepscan-signature": "sha256=" + createHmac("sha256", key).update(ts + "." + body).digest("hex") } });
    };
    assert.equal((await send("{}", "wrong-secret")).status, 401);
    assert.equal((await send("{}")).status, 400);
    // Liveness for tunnels and monitors, without exposing worker state.
    const health = await fetch(url + "/healthz");
    assert.equal(health.status, 200);
    assert.deepEqual(await health.json(), { ok: true });
    // Content-Type may carry parameters; another type is refused.
    const signed = (body: string, ts: string, type = "application/json") => fetch(url + "/v1/deep-scan", { method: "POST",
      headers: { "content-type": type, "x-qa-deepscan-timestamp": ts,
        "x-qa-deepscan-signature": "sha256=" + createHmac("sha256", secret).update(ts + "." + body).digest("hex") }, body });
    const now = String(Math.floor(Date.now() / 1000)), legacyBody = JSON.stringify({ url: origin + "/docs" });
    assert.equal((await signed(legacyBody, now, "application/json; charset=utf-8")).status, 200);
    assert.equal((await signed(legacyBody, now, "text/plain")).status, 404);

    // A begin retried byte-for-byte and once with a fresh timestamp both return a usable state, never 409.
    const scanId = randomUUID(), scope = "e".repeat(64);
    const begin = JSON.stringify({ scope, url: origin + "/about", command: { action: "begin", scanId, revision: 1 } });
    const first = await signed(begin, now), replay = await signed(begin, now);
    assert.equal(first.status, 200);
    const firstText = await first.text();
    assert.equal(await replay.text(), firstText);
    const retried = await signed(begin, String(Number(now) + 1));
    assert.equal(retried.status, 200);
    const state = scanUpdate.parse(await retried.json());
    assert.deepEqual([state.scanId, state.revision], [scanId, 1]);
    const cancel = JSON.stringify({ scope, url: origin + "/about", command: { action: "cancel", scanId, revision: 1 } });
    assert.equal((await signed(cancel, String(Number(now) + 2))).status, 200);

    const older = await callDeepScanWorker(origin + "/");
    assert.ok(older?.links.includes(origin + "/docs"), JSON.stringify(older));
  });
});
