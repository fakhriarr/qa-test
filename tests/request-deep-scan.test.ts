import assert from "node:assert/strict";
import { createHmac, randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { test, type TestContext } from "node:test";
import type { SupabaseClient } from "@supabase/supabase-js";
import { scanCommand, requestScanUpdate, type ScanUpdate } from "../src/contracts/hunt-scan";
import { requestScanDeepScanEnabled } from "../src/server/config";
import { requestScan, type RequestScanDeps } from "../src/server/request-scan";
import { claimScan, releaseScan } from "../src/server/scan-quota";
import { handleRequest } from "../src/server/api";
import { Fault } from "../src/server/errors";

const targetUrl = "https://shop.example/";
const secret = "s".repeat(32);
const config = { url: "https://worker.example.invalid", secret };
const workerOrigin = "https://worker.example.invalid";

function withEnv(t: TestContext, values: Record<string, string | undefined>) {
  const saved = Object.fromEntries(Object.keys(values).map(key => [key, process.env[key]]));
  for (const [key, value] of Object.entries(values)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; }
  t.after(() => { for (const [key, value] of Object.entries(saved)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; } });
}

type Draft = { revision: number; data: Record<string, unknown>; job_id: string | null };
function harness(options: { draft?: Partial<Draft> | null; deps?: Partial<RequestScanDeps> } = {}) {
  const draft: Draft | null = options.draft === null ? null : {
    revision: 3, data: { targetUrl }, job_id: null, ...options.draft };
  const calls = { post: [] as unknown[], discover: [] as string[], tables: [] as string[] };
  const chain = { eq: () => chain, maybeSingle: async () => ({ data: draft, error: null }) };
  const client = {
    from: (table: string) => {
      calls.tables.push(table);
      return { select: () => chain, insert: () => { throw new Error("no insert"); }, update: () => { throw new Error("no update"); },
        delete: () => { throw new Error("no delete"); }, upsert: () => { throw new Error("no upsert"); } };
    },
    rpc: () => { throw new Error("no rpc"); },
  } as unknown as SupabaseClient;
  const deps: RequestScanDeps = {
    enabled: () => true,
    config: () => config,
    post: async (_config, payload) => {
      calls.post.push(payload);
      const command = (payload as { command: { scanId: string; revision: number } }).command;
      return workerResponse({ scanId: command.scanId, revision: command.revision, status: "finished",
        stats: { discovered: 0, visited: 0, skipped: 0 }, reasons: [], targets: [] });
    },
    discover: async url => { calls.discover.push(url); return [targetUrl, targetUrl + "cart"]; },
    imported: async () => null,
    retryDelayMs: 0,
    ...options.deps,
  };
  return { client, draft, calls, deps };
}
const workerResponse = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });

type ScanTarget = ScanUpdate["targets"][number];
const page = (url: string, kind: ScanTarget["kind"] = "page", parentId: string | null = null): ScanTarget =>
  ({ id: randomUUID(), kind, parentId, label: url, url, locator: null, source: "scan", selected: true });
const update = (command: { scanId: string; revision: number }, extra: Partial<ScanUpdate> = {}): ScanUpdate =>
  ({ scanId: command.scanId, revision: command.revision, status: "finished",
    stats: { discovered: 0, visited: 0, skipped: 0 }, reasons: [], targets: [], ...extra });
const commandFor = (action: "begin" | "poll" | "finish" | "cancel", revision = 3) => ({ action, scanId: randomUUID(), revision }) as const;

test("draft preconditions: missing 404, locked 409, revision 409, invalid targetUrl 422 — before any worker call", async () => {
  const owner = "owner-" + randomUUID(), draftId = randomUUID();
  const missing = harness({ draft: null });
  await assert.rejects(requestScan(missing.client, owner, draftId, commandFor("begin"), missing.deps), { code: "DRAFT_NOT_FOUND", status: 404 });
  const locked = harness({ draft: { job_id: randomUUID() } });
  await assert.rejects(requestScan(locked.client, owner, draftId, commandFor("begin"), locked.deps), { code: "DRAFT_LOCKED", status: 409 });
  const stale = harness();
  await assert.rejects(requestScan(stale.client, owner, draftId, commandFor("begin", 2), stale.deps), { code: "REVISION_CONFLICT", status: 409 });
  for (const data of [{}, { targetUrl: "https:" }, { targetUrl: "http://" }, { targetUrl: "https://shop.example/#frag" }]) {
    const bad = harness({ draft: { data } });
    await assert.rejects(requestScan(bad.client, owner, draftId, commandFor("begin"), bad.deps), { code: "SCAN_TARGET", status: 422 }, JSON.stringify(data));
  }
  for (const view of [missing, locked, stale]) assert.deepEqual(view.calls.post, []);
});

test("scope HMAC covers qa-request-scan-v1|owner|draft|revision|url and every command is forwarded verbatim", async () => {
  const owner = "owner-" + randomUUID(), draftId = randomUUID();
  const envelope = "A".repeat(512);
  for (const command of [
    commandFor("begin"), commandFor("poll"), commandFor("finish"), commandFor("cancel"),
    { action: "resume", scanId: randomUUID(), revision: 3, envelope }] as const) {
    const run = harness();
    const result = await requestScan(run.client, owner, draftId, command, run.deps);
    assert.equal(result.scanId, command.scanId);
    assert.equal(run.calls.post.length, 1);
    const payload = run.calls.post[0] as { scope: string; url: string; command: unknown };
    const expected = createHmac("sha256", secret)
      .update(JSON.stringify(["qa-request-scan-v1", owner, draftId, 3, targetUrl])).digest("hex");
    assert.equal(payload.scope, expected, command.action);
    assert.notEqual(payload.scope, createHmac("sha256", secret)
      .update(JSON.stringify(["bug-hunt-v2", owner, draftId, 3, targetUrl])).digest("hex"), "Bug Hunt namespace is not reused");
    assert.equal(payload.url, targetUrl);
    assert.deepEqual(payload.command, command, "envelope and fields pass through unchanged");
    assert.equal(requestScanUpdate.safeParse(result).success, true);
  }
});

test("worker response must be consistent; candidates are same-origin, scope-valid, canonical and deduped", async () => {
  const owner = "owner-" + randomUUID(), draftId = randomUUID();
  const begin = commandFor("begin");
  const cmd = (payload: unknown) => (payload as { command: { scanId: string; revision: number } }).command;
  const postWith = (fn: (command: { scanId: string; revision: number }) => ScanUpdate, base: Partial<RequestScanDeps> = {}) =>
    harness({ ...base, deps: { ...base, post: async (_c, payload) => workerResponse(fn(cmd(payload))) } });

  const anchor = page(targetUrl + "docs#api", "anchor", randomUUID());
  const ok = postWith(command => update(command, { targets: [
    page(targetUrl), page(targetUrl + "cart"), page(targetUrl), anchor,
    page(targetUrl + "docs#api", "section", randomUUID()), page(targetUrl + "help?a=1#faq", "popup_trigger", randomUUID())] }));
  const result = await requestScan(ok.client, owner, draftId, begin, ok.deps);
  assert.equal(result.source, "deep-scan");
  assert.deepEqual(result.candidates, [targetUrl, targetUrl + "cart", targetUrl + "docs#api", targetUrl + "help?a=1#faq"]);
  assert.equal("targets" in result, false);

  for (const badTarget of [
    page("https://other.example/"), page("http://shop.example/"), page("https://user:pw@shop.example/"),
    page("https://shop.example/#"), page("javascript:alert(1)")]) {
    const bad = postWith(command => update(command, { targets: [page(targetUrl), badTarget] }));
    const fallback = await requestScan(bad.client, owner, draftId, commandFor("begin"), bad.deps);
    assert.equal(fallback.source, "discovery", badTarget.url);
    assert.ok(fallback.reasons.includes("fallback"));
    assert.deepEqual(bad.calls.discover, [targetUrl], badTarget.url);
  }

  const tooMany = postWith(command => update(command, { targets: Array.from({ length: 101 }, (_, i) => page(targetUrl + "p" + i)) }));
  const fallback = await requestScan(tooMany.client, owner, draftId, commandFor("begin"), tooMany.deps);
  assert.equal(fallback.source, "discovery", "101 candidates rejected -> fallback");

  for (const extra of [
    { status: "finished", publicKey: "AAAA" },
    { status: "running", targets: [page(targetUrl)] },
    { status: "login", publicKey: undefined, targets: [] },
    { status: "finished", scanId: randomUUID() }]) {
    const bad = postWith(command => ({ ...update(command), ...extra } as ScanUpdate));
    const outcome = await requestScan(bad.client, owner, draftId, commandFor("begin"), bad.deps);
    assert.equal(outcome.source, "discovery", JSON.stringify(extra));
  }
});

test("flag off or missing worker config falls back to discovery without calling the worker", async () => {
  const owner = "owner-" + randomUUID(), draftId = randomUUID();
  for (const deps of [{ enabled: () => false }, { config: () => null }, { config: () => ({ ...config, secret: "short" }) }]) {
    const run = harness({ deps });
    const result = await requestScan(run.client, owner, draftId, commandFor("begin"), run.deps);
    assert.deepEqual([result.status, result.source], ["finished", "discovery"]);
    assert.deepEqual(result.reasons, ["fallback"]);
    assert.deepEqual(result.stats, { discovered: 2, visited: 1, skipped: 1 });
    assert.deepEqual(result.candidates, [targetUrl, targetUrl + "cart"]);
    assert.deepEqual(run.calls.post, []);
    assert.deepEqual(run.calls.discover, [targetUrl]);
  }
  assert.equal(requestScanDeepScanEnabled({ QA_REQUEST_SCAN_DEEP_SCAN: "0" }), false);
  assert.equal(requestScanDeepScanEnabled({ QA_REQUEST_SCAN_DEEP_SCAN: "1" }), true);
  assert.equal(requestScanDeepScanEnabled({}), false);
});

test("worker outage: begin/poll/finish fall back after one retry, resume returns 503 without retry, cancel settles", async () => {
  const draftId = randomUUID();
  for (const action of ["begin", "poll", "finish"] as const) {
    const owner = "owner-" + randomUUID();
    for (const failure of ["503", "network"]) {
      let attempts = 0;
      const run = harness({ deps: { post: async () => {
        attempts++;
        if (failure === "503") return workerResponse({}, 503);
        throw new Error("network down");
      } } });
      const result = await requestScan(run.client, owner, draftId, commandFor(action), run.deps);
      assert.deepEqual([result.status, result.source, result.reasons], ["finished", "discovery", ["fallback"]], `${action} ${failure}`);
      assert.deepEqual(run.calls.discover, [targetUrl]);
      assert.equal(attempts, 2, `${action} ${failure}: exactly one retry`);
    }
  }
  const owner = "owner-" + randomUUID();
  let resumeAttempts = 0;
  const resume = harness({ deps: { post: async () => { resumeAttempts++; return workerResponse({}, 503); } } });
  await assert.rejects(requestScan(resume.client, owner, draftId,
    { action: "resume", scanId: randomUUID(), revision: 3, envelope: "A".repeat(512) }, resume.deps),
    (error: Fault) => error.status === 503 && error.code === "SCAN_UNAVAILABLE");
  assert.deepEqual(resume.calls.discover, [], "credentials never fall back to discovery");
  assert.equal(resumeAttempts, 1, "resume is never retried");

  const cancel = harness({ deps: { post: async () => workerResponse({}, 503) } });
  const cancelled = await requestScan(cancel.client, owner, draftId, commandFor("cancel"), cancel.deps);
  assert.deepEqual([cancelled.status, cancelled.candidates], ["cancelled", []]);
  assert.deepEqual(cancel.calls.discover, []);
});

test("a single transient worker failure is retried and still returns Deep Scan; 4xx is never retried", async () => {
  const owner = "owner-" + randomUUID(), draftId = randomUUID();
  const scanId = randomUUID();
  let calls = 0;
  const run = harness({ deps: { post: async (_c, payload) => {
    calls++;
    const command = (payload as { command: { scanId: string; revision: number } }).command;
    if (calls === 1) return workerResponse({}, 503);
    return workerResponse(update(command, { targets: [page(targetUrl), page(targetUrl + "cart")] }));
  } } });
  const result = await requestScan(run.client, owner, draftId, { action: "begin", scanId, revision: 3 }, run.deps);
  assert.deepEqual([result.source, result.candidates], ["deep-scan", [targetUrl, targetUrl + "cart"]]);
  assert.equal(calls, 2);

  for (const [status, code] of [[403, "SCAN_SCOPE"], [429, "SCAN_BUSY"], [409, "SCAN_EXPIRED"]] as const) {
    let attempts = 0;
    const refused = harness({ deps: { post: async () => { attempts++; return workerResponse({}, status); } } });
    await assert.rejects(requestScan(refused.client, owner, draftId, commandFor("begin"), refused.deps),
      (error: Fault) => error.code === code, String(status));
    assert.equal(attempts, 1, `${status} is not retried`);
  }
});

test("scan-import wins for begin before the worker; discovery fallback also prefers it", async () => {
  const owner = "owner-" + randomUUID(), draftId = randomUUID();
  const links = [targetUrl, targetUrl + "imported#x", targetUrl + "imported#x"];
  const run = harness({ deps: { imported: async () => links } });
  const result = await requestScan(run.client, owner, draftId, commandFor("begin"), run.deps);
  assert.deepEqual([result.status, result.source, result.reasons], ["finished", "scan-import", ["imported"]]);
  assert.deepEqual(result.candidates, [targetUrl, targetUrl + "imported#x"]);
  assert.deepEqual(run.calls.post, []);
});

test("draft changed while the worker ran: best-effort cancel then 409 REVISION_CONFLICT", async () => {
  const owner = "owner-" + randomUUID(), draftId = randomUUID();
  const run = harness();
  let first = true;
  run.deps.post = async (_c, payload) => {
    const command = (payload as { command: { scanId: string; revision: number; action: string } }).command;
    run.calls.post.push(payload);
    if (first) { first = false; run.draft!.revision = 4; }
    return workerResponse(update(command, { targets: [page(targetUrl)] }));
  };
  await assert.rejects(requestScan(run.client, owner, draftId, commandFor("begin"), run.deps), { code: "REVISION_CONFLICT", status: 409 });
  assert.equal(run.calls.post.length, 2);
  assert.equal((run.calls.post[1] as { command: { action: string } }).command.action, "cancel");
  assert.deepEqual(run.calls.tables, ["qa_request_drafts", "qa_request_drafts"], "only selects, no writes");
});

test("quota is shared with Bug Hunt: two active scans per owner, third begin is 429 SCAN_BUSY", async () => {
  const owner = "owner-" + randomUUID(), other = "owner-" + randomUUID(), draftId = randomUUID();
  const hold = harness({ deps: { post: async (_c, payload) => {
    const command = (payload as { command: { scanId: string; revision: number } }).command;
    return workerResponse(update(command, { status: "running" }));
  } } });
  await requestScan(hold.client, owner, draftId, commandFor("begin"), hold.deps);
  // A Bug Hunt scan (same quota module) occupies the second slot.
  const bugHuntScan = randomUUID();
  claimScan(owner, bugHuntScan);
  await assert.rejects(requestScan(hold.client, owner, draftId, commandFor("begin"), hold.deps),
    (error: Fault) => error.status === 429 && error.code === "SCAN_BUSY" && error.message.includes("Terlalu banyak scan aktif"));
  const otherRun = await requestScan(hold.client, other, draftId, commandFor("begin"), hold.deps);
  assert.equal(otherRun.status, "running", "another owner still begins");
  releaseScan(owner, bugHuntScan);
  const third = await requestScan(hold.client, owner, draftId, commandFor("begin"), hold.deps);
  assert.equal(third.status, "running");
});

test("Next route file exists for POST /api/v1/drafts/[draftId]/scans", async () => {
  const file = new URL("../src/app/api/v1/drafts/[draftId]/scans/route.ts", import.meta.url);
  const source = await readFile(file, "utf8");
  assert.match(source, /export const runtime = "nodejs";/);
  assert.match(source, /export const dynamic = "force-dynamic";/);
  assert.match(source, /export const POST = handle;/);
  assert.doesNotMatch(source, /export const (GET|PUT|PATCH|DELETE)\b/, "only POST is exported");
  const route = await import(file.href) as { POST?: unknown; runtime?: string; dynamic?: string };
  assert.equal(typeof route.POST, "function", "the route forwards POST to the shared handler");
  assert.equal(route.runtime, "nodejs");
  assert.equal(route.dynamic, "force-dynamic");
});

test("API: POST /api/v1/drafts/{id}/scans requires a session and rejects unknown fields", async t => {
  const origin = "https://dashboard.example.com", authOrigin = "https://fixture-auth.example.com", owner = randomUUID();
  withEnv(t, { NODE_ENV: "production", QA_APP_ORIGIN: origin, NEXT_PUBLIC_SUPABASE_URL: authOrigin,
    NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY: "sb_publishable_synthetic", QA_DEEP_SCAN_URL: workerOrigin,
    QA_DEEP_SCAN_SECRET: secret, QA_REQUEST_SCAN_DEEP_SCAN: "1" });
  const draftId = randomUUID(), bodies: unknown[] = [];
  t.mock.method(globalThis, "fetch", async (input: string | URL | Request, init?: RequestInit) => {
    const u = new URL(input instanceof Request ? input.url : input), h = new Headers(init?.headers);
    if (u.origin === workerOrigin) {
      const payload = JSON.parse(String(init?.body)) as { command: { scanId: string; revision: number } };
      bodies.push(payload);
      return workerResponse(update(payload.command, { targets: [page(targetUrl), page(targetUrl + "cart")] }));
    }
    assert.equal(u.origin, authOrigin);
    if (u.pathname === "/auth/v1/user") {
      return h.get("authorization")?.startsWith("Bearer ") ? Response.json({ id: owner }) : Response.json({ message: "no session" }, { status: 401 });
    }
    if (u.pathname === "/rest/v1/qa_members") return Response.json({ active: true });
    if (u.pathname === "/rest/v1/qa_request_drafts") return Response.json({ revision: 3, data: { targetUrl }, job_id: null });
    assert.fail("Unexpected request " + u.pathname);
  });
  const session = { access_token: "synthetic-a", refresh_token: "r", expires_at: Math.floor(Date.now() / 1000) + 3600, user: { id: owner } };
  const call = (method: string, body?: unknown, cookie = true) => handleRequest(new Request(origin + `/api/v1/drafts/${draftId}/scans`, {
    method, headers: { host: "dashboard.example.com", origin, "content-type": "application/json",
      ...(cookie ? { cookie: "sb-fixture-auth-auth-token=base64-" + Buffer.from(JSON.stringify(session)).toString("base64url") } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
  }));
  const scanId = randomUUID();
  const ok = await call("POST", { action: "begin", revision: 3, scanId });
  assert.equal(ok.status, 200, JSON.stringify(await ok.clone().json()));
  const parsed = requestScanUpdate.parse(await ok.json());
  assert.deepEqual([parsed.scanId, parsed.source, parsed.candidates], [scanId, "deep-scan", [targetUrl, targetUrl + "cart"]]);
  assert.equal((bodies[0] as { scope: string }).scope, createHmac("sha256", secret)
    .update(JSON.stringify(["qa-request-scan-v1", owner, draftId, 3, targetUrl])).digest("hex"));

  assert.equal((await call("GET")).status, 405);
  assert.equal((await call("POST", { action: "begin", revision: 3, scanId }, false)).status, 401);
  assert.equal((await call("POST", { action: "begin", revision: 3, scanId, extra: 1 })).status, 400);
  assert.equal((await call("POST", { action: "resume", revision: 3, scanId, envelope: "short" })).status, 400);
  assert.equal(scanCommand.safeParse({ action: "begin", revision: 3, scanId }).success, true);
});
