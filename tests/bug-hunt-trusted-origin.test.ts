import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test, type TestContext } from "node:test";
import type { SupabaseClient } from "@supabase/supabase-js";
import { BUG_HUNT_ERRORS, BUG_HUNT_FOCUS, BUG_HUNT_REPORT_TEMPLATE, BUG_HUNT_CREDENTIALS_MESSAGE, bugHuntBrief,
  bugHuntCallback, bugHuntOriginCheckRequest, bugHuntProductionBrief, createBugHuntProductionDraft, replaceBugHuntProductionDraft,
  wantsDummySubmit, type BugHuntAuthorization, type BugHuntProductionRun } from "../src/contracts/bug-hunt";
import { bugHuntPersistenceFault, BugHuntPersistentStore, buildDeepScanInventory, LOGIN_WALL_WARNING,
  CROSS_ORIGIN_REDIRECT_MESSAGE } from "../src/server/bug-hunt-persistence";
import { buildBugHuntDispatch, buildBugHuntPolicy, bugHuntCallbackToken } from "../src/server/bug-hunt-webhook";
import { handleBugHunt } from "../src/server/bug-hunt-api";
import { readBugHuntWebhookConfig } from "../src/server/config";
import { Fault } from "../src/server/errors";
import { signOpenBotWebhook } from "../src/server/webhook";

const stagingBo = "https://staging-bo.jogjacodinghouse.com";
const webhook = readBugHuntWebhookConfig({ QA_BUG_HUNT_WEBHOOK_URL: "https://routine.example.com/hook",
  QA_BUG_HUNT_WEBHOOK_SECRET: "synthetic-test-signing-material" });
const baseBrief = { environmentId: "staging", startUrl: stagingBo + "/", focus: ["functional"], prohibitions: ["Jangan hapus data."],
  instructions: "Periksa halaman daftar.", } as const;
const dummyBrief = { ...baseBrief, focus: [...BUG_HUNT_FOCUS], options: { submitDummyData: true } };
const mkRun = (brief: Record<string, unknown>, policyVersion: string): BugHuntProductionRun => {
  const runId = randomUUID(), snapshotId = randomUUID(), targetId = randomUUID();
  return { runId, status: "scope_locked", deliveryStatus: "not_sent", snapshotHash: "a".repeat(64),
    snapshot: { snapshotId, draftId: randomUUID(), revision: 1, createdAt: new Date().toISOString(), brief, policyVersion,
      targets: [{ id: targetId, kind: "page", parentId: null, label: "Home", url: String(brief.startUrl), locator: null, source: "manual", selected: true }] },
    artifact: null, result: null, error: null, version: 1, createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
  } as unknown as BugHuntProductionRun;
};
const verified = (overrides: Partial<BugHuntAuthorization> = {}): BugHuntAuthorization => ({ mode: "staging_dummy_submit", origin: stagingBo,
  originCheck: { status: "verified_staging", source: "server_registry", checkedAt: "2026-12-23T00:00:00.000Z" }, ...overrides });
const readonlyAuth = (status: BugHuntAuthorization["originCheck"]["status"]): BugHuntAuthorization => ({ mode: "readonly", origin: stagingBo,
  originCheck: { status, source: "server_registry", checkedAt: "2026-12-23T00:00:00.000Z" } });

// --- contracts --------------------------------------------------------------------------------

test("focus: six canonical values, unique, legacy briefs without options stay valid", () => {
  assert.deepEqual([...BUG_HUNT_FOCUS], ["functional", "visual", "content", "validation", "data_consistency", "passive_security"]);
  assert.ok(bugHuntProductionBrief.safeParse({ ...baseBrief, focus: [...BUG_HUNT_FOCUS] }).success);
  assert.ok(bugHuntProductionBrief.safeParse({ ...baseBrief, focus: ["functional", "visual", "content"] }).success, "legacy 3-focus brief");
  assert.ok(bugHuntProductionBrief.safeParse({ ...baseBrief, focus: [] }).success);
  assert.equal(bugHuntProductionBrief.safeParse({ ...baseBrief, focus: ["functional", "functional"] }).success, false, "duplicate");
  assert.equal(bugHuntProductionBrief.safeParse({ ...baseBrief, focus: ["performance"] }).success, false, "foreign value");
  assert.equal(bugHuntProductionBrief.safeParse({ ...baseBrief, focus: [...BUG_HUNT_FOCUS, "functional"] }).success, false, "7 values");
  assert.equal(bugHuntBrief.safeParse({ ...baseBrief, startUrl: "https://example.com/", focus: [...BUG_HUNT_FOCUS] }).success, true);
});

test("brief.options: optional strict {submitDummyData:boolean}; absent means false", () => {
  assert.equal(wantsDummySubmit(baseBrief as never), false);
  assert.equal(wantsDummySubmit({ options: { submitDummyData: false } }), false);
  assert.equal(wantsDummySubmit({ options: { submitDummyData: true } }), true);
  assert.ok(bugHuntProductionBrief.safeParse({ ...baseBrief, options: { submitDummyData: false } }).success);
  assert.ok(bugHuntProductionBrief.safeParse(dummyBrief).success);
  for (const options of [{ submitDummyData: "yes" }, { submitDummyData: true, extra: 1 }, {}, null, []]) {
    assert.equal(bugHuntProductionBrief.safeParse({ ...baseBrief, options }).success, false, JSON.stringify(options));
  }
  assert.equal(bugHuntProductionBrief.safeParse({ ...baseBrief, ownerId: randomUUID() }).success, false);
  assert.ok(createBugHuntProductionDraft.safeParse({ brief: dummyBrief, targets: [] }).success);
  assert.ok(replaceBugHuntProductionDraft.safeParse({ revision: 1, brief: dummyBrief, targets: [] }).success);
});

test("credential guard rejects assignments with a clear message, but not ordinary prose", () => {
  for (const text of ["password: abc123", "login pakai Password=Rahasia1", "kata sandi: abc", "token=eyJhbGciOiJIUzI1NiJ9", "api_key: sk-1234",
    "cookie: session=abc", "Authorization Bearer abcdefghijklmnop1234", "username: admin password: x", "email: a@b.co pass: x"]) {
    for (const field of ["instructions", "prohibitions"] as const) {
      const brief = { ...baseBrief, [field]: field === "instructions" ? text : [text] };
      const parsed = bugHuntProductionBrief.safeParse(brief);
      assert.equal(parsed.success, false, `${field}: ${text}`);
      assert.ok(!parsed.success && parsed.error.issues.some(issue => issue.message === BUG_HUNT_CREDENTIALS_MESSAGE), text);
    }
  }
  for (const text of ["Jangan ubah password pengguna.", "Jangan menyimpan token apa pun.", "Periksa pesan error pada form login", "Tidak boleh membuka cookie banner"]) {
    assert.ok(bugHuntProductionBrief.safeParse({ ...baseBrief, instructions: text, prohibitions: [text] }).success, text);
  }
});

test("origin-check request/error codes; ORIGIN_NOT_TRUSTED (422) differs from CSRF ORIGIN_NOT_ALLOWED (403)", () => {
  assert.equal(BUG_HUNT_ERRORS.ORIGIN_NOT_TRUSTED, 422);
  assert.equal(BUG_HUNT_ERRORS.ORIGIN_NOT_ALLOWED, 403);
  assert.ok(bugHuntOriginCheckRequest.safeParse({ startUrl: stagingBo + "/" }).success);
  for (const bad of [{ startUrl: "http://x.com/" }, { startUrl: stagingBo + "/?q=1" }, { startUrl: stagingBo + "/", extra: 1 }, {}]) {
    assert.equal(bugHuntOriginCheckRequest.safeParse(bad).success, false);
  }
  const fault = bugHuntPersistenceFault({ code: "PT422", message: "ORIGIN_NOT_TRUSTED" });
  assert.equal(fault.status, 422); assert.equal(fault.code, "ORIGIN_NOT_TRUSTED");
  assert.match(fault.message, /tidak lagi terverifikasi/);
});

// --- policy v2 --------------------------------------------------------------------------------

test("policy: dummy submit only when claim authorization AND snapshot agree; shape matches spec B4", () => {
  const run = mkRun(dummyBrief, "bug-hunt-policy-v2");
  const policy = buildBugHuntPolicy(run, verified());
  assert.equal(policy.mode, "staging_dummy_submit");
  assert.equal(policy.version, "bug-hunt-policy-v2");
  assert.equal(policy.sameOrigin, stagingBo);
  assert.deepEqual(policy.forbidden, ["performance_testing", "security_exploitation", "destructive_mutations"]);
  assert.deepEqual(policy.originCheck, { status: "verified_staging", source: "server_registry", checkedAt: "2026-12-23T00:00:00.000Z" });
  assert.deepEqual(policy.permissions, { submitDummyData: true, maxSavedRecords: 10, dummyDataPrefix: "[QA]", dummyEmailDomain: "example.com",
    allowedOrigins: [stagingBo], onCrossOriginRedirect: "stop", countOnlyPersistedRecords: true });
  for (const action of ["edit_existing_data", "delete_data", "payment", "send_email", "send_whatsapp", "send_notification", "upload_file",
    "fuzzing", "injection", "auth_bypass", "port_scan", "exploitation", "performance_testing", "store_or_reveal_credentials"]) {
    assert.ok(policy.forbiddenActions.includes(action), action);
  }
  assert.equal(policy.forbiddenActions.includes("create_data"), false);
  assert.deepEqual(policy.security, { passiveOnly: true, allowed: ["response_headers", "cookie_attributes", "visible_information"] });
  assert.equal(policy.instructionsCanOnlyRestrict, true);
  assert.equal(policy.snapshotPolicyVersion, "bug-hunt-policy-v2");
  assert.match(JSON.stringify(policy.reporting), /Data dummy tersimpan: N/);
});

test("policy fails closed to read-only for toggle off, production, unverified, legacy, missing or inconsistent authorization", () => {
  const cases: Array<[string, BugHuntProductionRun, BugHuntAuthorization | undefined | null, string]> = [
    ["toggle off, verified origin", mkRun({ ...baseBrief, options: { submitDummyData: false } }, "bug-hunt-policy-v2"), readonlyAuth("verified_staging"), "verified_staging"],
    ["no options, no authorization", mkRun(baseBrief, "bug-hunt-policy-v2"), undefined, "unverified"],
    ["null authorization with toggle on", mkRun(dummyBrief, "bug-hunt-policy-v2"), null, "unverified"],
    ["production label even if claim says dummy", mkRun({ ...dummyBrief, environmentId: "production" }, "bug-hunt-policy-v2"), verified(), "production"],
    ["development label even if claim says dummy", mkRun({ ...dummyBrief, environmentId: "development" }, "bug-hunt-policy-v2"), verified(), "verified_staging"],
    ["unverified status", mkRun(dummyBrief, "bug-hunt-policy-v2"), verified({ originCheck: { status: "unverified", source: "server_registry", checkedAt: "x" } }), "unverified"],
    ["origin mismatch", mkRun(dummyBrief, "bug-hunt-policy-v2"), verified({ origin: "https://other.example.com" }), "unverified"],
    ["claim says readonly", mkRun(dummyBrief, "bug-hunt-policy-v2"), readonlyAuth("verified_staging"), "verified_staging"],
    ["legacy snapshot is never upgraded", mkRun(dummyBrief, "open-readonly-v1"), verified(), "legacy_snapshot"],
    ["read-only-v1 legacy", mkRun(baseBrief, "read-only-v1"), undefined, "legacy_snapshot"],
  ];
  for (const [name, run, authorization, status] of cases) {
    const policy = buildBugHuntPolicy(run, authorization);
    assert.equal(policy.mode, "readonly", name);
    assert.equal(policy.version, "bug-hunt-policy-v2", name);
    assert.equal(policy.originCheck.status, status, name);
    assert.deepEqual(policy.permissions, { submitDummyData: false, maxSavedRecords: 0, allowedOrigins: [], onCrossOriginRedirect: "stop" }, name);
    assert.ok(policy.forbiddenActions.includes("create_data") && policy.forbiddenActions.includes("submit_forms"), name);
    assert.equal(policy.snapshotPolicyVersion, run.snapshot.policyVersion, name);
    assert.equal(policy.sameOrigin, new URL(String(run.snapshot.brief.startUrl)).origin, name);
  }
});

test("dispatch payload: v2 policy, old fields intact, callback/report contract unchanged, signed, under 64 KiB", () => {
  const run = mkRun(dummyBrief, "bug-hunt-policy-v2");
  const dispatch = buildBugHuntDispatch("https://dashboard.example.com", webhook, run, verified(), 123000);
  const data = dispatch.payload.data;
  assert.equal(data.policy.mode, "staging_dummy_submit");
  assert.equal(data.schemaVersion, 2);
  assert.deepEqual(data.focus, [...BUG_HUNT_FOCUS]);
  assert.equal(data.startUrl, stagingBo + "/"); assert.equal(data.environment, "staging");
  assert.deepEqual(data.reportTemplate, BUG_HUNT_REPORT_TEMPLATE); assert.equal(data.reportTemplate.columns.length, 12);
  assert.equal(data.callback.token, bugHuntCallbackToken(webhook.callbackKeyMaterial, run.runId, run.snapshot.snapshotId));
  assert.equal(JSON.stringify(data).includes("options"), false, "brief.options is not forwarded; only policy carries permission");
  assert.equal(dispatch.headers["x-openbot-signature"], signOpenBotWebhook(webhook.webhookSecret, "123", "qa-bug-hunt:" + run.runId, dispatch.bytes));
  assert.ok(dispatch.bytes.length < 65536, String(dispatch.bytes.length));
  const fallback = buildBugHuntDispatch("https://dashboard.example.com", webhook, run, undefined, 123000);
  assert.equal(fallback.payload.data.policy.mode, "readonly", "builder defaults to read-only without a claim authorization");
  assert.equal(bugHuntCallback.safeParse({ schemaVersion: 3, eventId: randomUUID(), runId: run.runId, snapshotId: run.snapshot.snapshotId, sequence: 1, status: "running" }).success, false);
});

// --- persistence: dispatch/start use the claim authorization ------------------------------------

function env(t: TestContext) {
  const values = { QA_APP_ORIGIN: "https://dashboard.example.com", NEXT_PUBLIC_SUPABASE_URL: "https://fixture-auth.example.com",
    NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY: "sb_publishable_synthetic", QA_BUG_HUNT_WEBHOOK_URL: webhook.webhookUrl,
    QA_BUG_HUNT_WEBHOOK_SECRET: webhook.webhookSecret, QA_BUG_HUNT_CALLBACK_SECRET: "" };
  const old = Object.fromEntries(Object.keys(values).map(key => [key, process.env[key]]));
  Object.assign(process.env, values);
  t.after(() => { for (const [key, value] of Object.entries(old)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; } });
}
function fakeClient(run: BugHuntProductionRun, rpc: (name: string, args: Record<string, unknown>) => Promise<{ data?: unknown; error?: unknown }>) {
  const row = { run_id: run.runId, status: run.status, delivery_status: run.deliveryStatus, result: null, last_error: null, version: 1,
    created_at: run.createdAt, updated_at: run.updatedAt, snapshot: { snapshot: run.snapshot, sha256: run.snapshotHash }, artifact: null };
  const chain = { eq: () => chain, maybeSingle: async () => ({ data: row, error: null }) };
  return { from: () => ({ select: () => chain }), rpc } as unknown as SupabaseClient;
}

test("dispatch() builds the policy from the claim authorization, never from the brief", async t => {
  env(t);
  for (const [claimAuth, expected] of [[verified(), "staging_dummy_submit"], [readonlyAuth("verified_staging"), "readonly"], [undefined, "readonly"]] as const) {
    const run = mkRun(dummyBrief, "bug-hunt-policy-v2"), sent: Array<{ data: { policy: { mode: string } } }> = [], calls: string[] = [];
    t.mock.method(globalThis, "fetch", async (_url: unknown, init?: RequestInit) => {
      sent.push(JSON.parse(Buffer.from(init!.body as Uint8Array).toString())); return new Response(null, { status: 202 });
    });
    const store = new BugHuntPersistentStore(fakeClient(run, async name => {
      calls.push(name);
      if (name === "qa_bug_hunt_claim_dispatch") return { data: { replay: false, attemptId: randomUUID(), status: "scope_locked", deliveryStatus: "sending", authorization: claimAuth } };
      return { data: { runId: run.runId, status: "dispatched", deliveryStatus: "accepted", replay: false } };
    }));
    const result = await store.dispatch(randomUUID(), run.runId);
    assert.equal(result.deliveryStatus, "accepted");
    assert.equal(sent.length, 1); assert.equal(sent[0].data.policy.mode, expected);
    assert.deepEqual(calls, ["qa_bug_hunt_claim_dispatch", "qa_bug_hunt_record_webhook_outcome"]);
    (globalThis.fetch as unknown as { mock: { restore(): void } }).mock.restore();
  }
});

for (const action of ["dispatch", "retry", "reconcile"] as const) {
  test(`dispatch() ${action}: ORIGIN_NOT_TRUSTED from claim is HTTP 422 and sends nothing`, async t => {
    env(t);
    const run = mkRun(dummyBrief, "bug-hunt-policy-v2"), calls: string[] = [];
    const fetchMock = t.mock.method(globalThis, "fetch", async () => new Response(null, { status: 202 }));
    const store = new BugHuntPersistentStore(fakeClient(run, async (name, args) => {
      calls.push(name);
      assert.equal(args.p_retry, action === "retry"); assert.equal(args.p_reconcile, action === "reconcile");
      return { error: { code: "PT422", message: "ORIGIN_NOT_TRUSTED" } };
    }));
    await assert.rejects(store.dispatch(randomUUID(), run.runId, action), (error: Fault) => error.status === 422 && error.code === "ORIGIN_NOT_TRUSTED");
    assert.deepEqual(calls, ["qa_bug_hunt_claim_dispatch"]);
    assert.equal(fetchMock.mock.callCount(), 0);
  });
}

test("start(): origin revoked between start and dispatch returns the run (not_sent) plus the error; start-time refusal stays an error", async t => {
  env(t);
  const run = mkRun(dummyBrief, "bug-hunt-policy-v2");
  const fetchMock = t.mock.method(globalThis, "fetch", async () => new Response(null, { status: 202 }));
  const started = { runId: run.runId, status: "scope_locked", snapshotId: run.snapshot.snapshotId, snapshotHash: run.snapshotHash, replay: false };
  const store = new BugHuntPersistentStore(fakeClient(run, async name =>
    name === "qa_bug_hunt_start" ? { data: started } : { error: { code: "PT422", message: "ORIGIN_NOT_TRUSTED" } }));
  const result = await store.start(randomUUID(), randomUUID(), 1, randomUUID());
  assert.equal(result.runId, run.runId); assert.equal(result.status, "scope_locked"); assert.equal(result.deliveryStatus, "not_sent");
  assert.equal(result.error?.code, "ORIGIN_NOT_TRUSTED");
  const refused = new BugHuntPersistentStore(fakeClient(run, async () => ({ error: { code: "PT422", message: "ORIGIN_NOT_TRUSTED" } })));
  await assert.rejects(refused.start(randomUUID(), randomUUID(), 1, randomUUID()), { code: "ORIGIN_NOT_TRUSTED", status: 422 });
  assert.equal(fetchMock.mock.callCount(), 0);
});

test("POST /api/v1/bug-hunts/origin-checks calls the registry RPC; GET and bad bodies are rejected", async t => {
  const origin = "https://dashboard.example.com", authOrigin = "https://fixture-auth.example.com", owner = randomUUID();
  const values = { NODE_ENV: "production", QA_APP_ORIGIN: origin, NEXT_PUBLIC_SUPABASE_URL: authOrigin,
    NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY: "sb_publishable_synthetic" } as Record<string, string>;
  const old = Object.fromEntries(Object.keys(values).map(key => [key, process.env[key]]));
  Object.assign(process.env, values); delete process.env.QA_BUG_HUNT_FIXTURE; delete process.env.QA_BUG_HUNT_PERSISTENCE_PREVIEW;
  t.after(() => { for (const [key, value] of Object.entries(old)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; } });
  const rpcCalls: Array<{ name: string; body: unknown }> = [];
  t.mock.method(globalThis, "fetch", async (input: string | URL | Request, init?: RequestInit) => {
    const u = new URL(input instanceof Request ? input.url : input);
    assert.equal(u.origin, authOrigin);
    if (u.pathname === "/auth/v1/user") return Response.json({ id: owner });
    if (u.pathname === "/rest/v1/qa_members") return Response.json([{ active: true }]);
    if (u.pathname === "/rest/v1/rpc/qa_bug_hunt_origin_status") {
      const body = JSON.parse(String(init?.body)); rpcCalls.push({ name: "origin_status", body });
      return Response.json({ origin: stagingBo, status: body.p_url.startsWith(stagingBo) ? "verified_staging" : "unverified" });
    }
    assert.fail("Unexpected request " + u.pathname);
  });
  const call = (method: string, body?: unknown) => {
    const session = { access_token: "synthetic-a", refresh_token: "r", expires_at: Math.floor(Date.now() / 1000) + 3600, user: { id: owner } };
    return handleBugHunt(new Request(origin + "/api/v1/bug-hunts/origin-checks", { method, headers: { host: new URL(origin).host, origin,
      "content-type": "application/json", cookie: "sb-fixture-auth-auth-token=base64-" + Buffer.from(JSON.stringify(session)).toString("base64url") },
    body: body === undefined ? undefined : JSON.stringify(body) }));
  };
  const ok = await call("POST", { startUrl: stagingBo + "/" });
  assert.equal(ok.status, 200); assert.deepEqual(await ok.json(), { origin: stagingBo, status: "verified_staging" });
  assert.deepEqual(rpcCalls[0].body, { p_url: stagingBo + "/" });
  assert.equal((await call("GET")).status, 405);
  const bad = await call("POST", { startUrl: "http://staging-bo.jogjacodinghouse.com/" });
  assert.equal(bad.status, 400); assert.equal((await bad.json()).error.code, "INVALID_REQUEST");
  assert.equal(rpcCalls.length, 1);
});

// --- scan: login wall, redirect warnings, query stripping ------------------------------------------

const scanOrigin = "https://approved.example.com", scanStart = scanOrigin + "/", scanDraft = randomUUID();
function scanStore(readHtml: (target: string) => Promise<{ url: URL; html: string }>, readScanImport?: (url: string) => Promise<unknown>,
  deep?: (url: string) => Promise<null>) {
  const rpc = async () => ({ data: { revision: 1, origin: scanOrigin, startUrl: scanStart } });
  return new BugHuntPersistentStore({ rpc } as unknown as SupabaseClient, readHtml, async () => [], deep ?? (async () => null), readScanImport as never);
}
const richHtml = `<a href="/help">Help</a><section id="s1"><h2>Bagian</h2></section>`;

test("scan: same-origin redirect to a login path yields only the start page and a login warning", async () => {
  const store = scanStore(async () => ({ url: new URL(scanOrigin + "/login"), html: richHtml + "<form><input type=text><input type=password></form>" }));
  const scan = await store.scan(randomUUID(), scanDraft, 1);
  assert.equal(scan.partial, true);
  assert.deepEqual(scan.warnings, [LOGIN_WALL_WARNING]);
  assert.equal(scan.targets.length, 1);
  assert.equal(scan.targets[0].url, scanStart); assert.equal(scan.targets[0].selected, true);
});

test("scan: redirect to a non-login path with a password field is also a wall; login-like path alone is a wall", async () => {
  const passwordOnly = scanStore(async () => ({ url: new URL(scanOrigin + "/portal"), html: "<form><input type='PASSWORD' name=p></form>" }));
  assert.deepEqual((await passwordOnly.scan(randomUUID(), scanDraft, 1)).warnings, [LOGIN_WALL_WARNING]);
  const pathOnly = scanStore(async () => ({ url: new URL(scanOrigin + "/sso/start"), html: richHtml }));
  assert.deepEqual((await pathOnly.scan(randomUUID(), scanDraft, 1)).targets.map(t => t.url), [scanStart]);
});

test("scan: no redirect keeps today's behaviour even for a login page; benign redirect keeps inventory and adds a warning", async () => {
  const same = scanStore(async () => ({ url: new URL(scanStart), html: richHtml + "<input type=password>" }));
  const unchanged = await same.scan(randomUUID(), scanDraft, 1);
  assert.ok(unchanged.targets.length > 1); assert.equal(unchanged.warnings.length, 1);
  assert.ok(!unchanged.warnings.includes(LOGIN_WALL_WARNING));
  const moved = scanStore(async () => ({ url: new URL(scanOrigin + "/id/"), html: richHtml }));
  const scan = await moved.scan(randomUUID(), scanDraft, 1);
  assert.ok(scan.targets.length > 1);
  assert.ok(scan.warnings.some(w => w.includes("dialihkan ke /id/")), scan.warnings.join("|"));
});

test("scan: cross-origin redirect (SSO) is an error that explains SSO and the manual/import options", async () => {
  const store = scanStore(async () => ({ url: new URL("https://idp.example.org/login"), html: "<input type=password>" }));
  await assert.rejects(store.scan(randomUUID(), scanDraft, 1), (error: Fault) => error.code === "SCAN_UNAVAILABLE" && error.message === CROSS_ORIGIN_REDIRECT_MESSAGE);
  assert.match(CROSS_ORIGIN_REDIRECT_MESSAGE, /SSO/); assert.match(CROSS_ORIGIN_REDIRECT_MESSAGE, /QA Scan Import/);
});

test("scan: login wall does not fall through to Deep Scan, and an import captured on a login page is treated as a wall", async () => {
  let deepCalls = 0;
  const wall = scanStore(async () => ({ url: new URL(scanOrigin + "/login"), html: "<input type=password>" }), undefined, async () => { deepCalls++; return null; });
  await wall.scan(randomUUID(), scanDraft, 1);
  assert.equal(deepCalls, 0);
  const imported = { finalUrl: scanOrigin + "/masuk", links: [scanOrigin + "/help"], sections: [], popups: [], warnings: [], hasPasswordField: true };
  const store = scanStore(async () => assert.fail("server fetch must not run when an import exists"), async () => imported as never);
  const scan = await store.scan(randomUUID(), scanDraft, 1);
  assert.deepEqual(scan.warnings, [LOGIN_WALL_WARNING]); assert.deepEqual(scan.targets.map(t => t.url), [scanStart]);
  const normal = scanStore(async () => assert.fail("unused"), async () => ({ ...imported, finalUrl: scanStart, hasPasswordField: false }) as never);
  assert.ok((await normal.scan(randomUUID(), scanDraft, 1)).targets.length > 1);
});

test("buildDeepScanInventory drops query from the final URL and warns; redirect is reported", () => {
  const start = new URL(scanStart);
  const scan = buildDeepScanInventory({ finalUrl: scanOrigin + "/orders?page=2#x", links: [], sections: [], popups: [], warnings: ["warn"] }, start, 3);
  assert.equal(scan.targets[0].url, scanOrigin + "/orders");
  assert.ok(scan.warnings.includes("warn"));
  assert.ok(scan.warnings.some(w => w.includes("Query")));
  assert.ok(scan.warnings.some(w => w.includes("dialihkan ke /orders")));
  const plain = buildDeepScanInventory({ finalUrl: scanStart, links: [], sections: [], popups: [], warnings: [] }, start, 3);
  assert.equal(plain.targets[0].url, scanStart); assert.equal(plain.warnings.length, 1);
});
