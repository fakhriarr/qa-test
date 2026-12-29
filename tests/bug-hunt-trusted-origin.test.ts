import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test, type TestContext } from "node:test";
import type { SupabaseClient } from "@supabase/supabase-js";
import { BUG_HUNT_ENDPOINTS, BUG_HUNT_ERRORS, BUG_HUNT_FOCUS, BUG_HUNT_REPORT_TEMPLATE, BUG_HUNT_CREDENTIALS_MESSAGE,
  bugHuntBrief, bugHuntCallback, bugHuntProductionBrief, createBugHuntProductionDraft, replaceBugHuntProductionDraft,
  type BugHuntAuthorization, type BugHuntProductionRun } from "../src/contracts/bug-hunt";
import { BugHuntPersistentStore, buildDeepScanInventory, LOGIN_WALL_WARNING,
  CROSS_ORIGIN_REDIRECT_MESSAGE } from "../src/server/bug-hunt-persistence";
import { buildBugHuntDispatch, buildBugHuntPolicy, bugHuntCallbackToken } from "../src/server/bug-hunt-webhook";
import { handleBugHunt } from "../src/server/bug-hunt-api";
import { readBugHuntWebhookConfig } from "../src/server/config";
import { Fault } from "../src/server/errors";
import { signOpenBotWebhook } from "../src/server/webhook";

const staging = "https://staging.example.com";
const webhook = readBugHuntWebhookConfig({ QA_BUG_HUNT_WEBHOOK_URL: "https://routine.example.com/hook",
  QA_BUG_HUNT_WEBHOOK_SECRET: "synthetic-test-signing-material" });
const baseBrief = { environmentId: "staging", startUrl: staging + "/", focus: ["functional"], prohibitions: ["Jangan hapus data."],
  instructions: "Periksa halaman daftar." } as const;
const dummyBrief = { ...baseBrief, focus: [...BUG_HUNT_FOCUS] };
const mkRun = (brief: Record<string, unknown>, policyVersion: string): BugHuntProductionRun => {
  const runId = randomUUID(), snapshotId = randomUUID(), targetId = randomUUID();
  return { runId, status: "scope_locked", deliveryStatus: "not_sent", snapshotHash: "a".repeat(64),
    snapshot: { snapshotId, draftId: randomUUID(), revision: 1, createdAt: new Date().toISOString(), brief, policyVersion,
      targets: [{ id: targetId, kind: "page", parentId: null, label: "Home", url: String(brief.startUrl), locator: null, source: "manual", selected: true }] },
    artifact: null, result: null, error: null, version: 1, createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
  } as unknown as BugHuntProductionRun;
};
const dummyAuth = (origin = staging): BugHuntAuthorization => ({ mode: "dummy_submit", origin });
const readonlyAuth = (origin: string | null = staging): BugHuntAuthorization => ({ mode: "readonly", origin });

// --- contracts --------------------------------------------------------------------------------

test("focus: six canonical values, unique; briefs no longer accept the removed options key", () => {
  assert.deepEqual([...BUG_HUNT_FOCUS], ["functional", "visual", "content", "validation", "data_consistency", "passive_security"]);
  assert.ok(bugHuntProductionBrief.safeParse({ ...baseBrief, focus: [...BUG_HUNT_FOCUS] }).success);
  assert.ok(bugHuntProductionBrief.safeParse({ ...baseBrief, focus: ["functional", "visual", "content"] }).success, "legacy 3-focus brief");
  assert.ok(bugHuntProductionBrief.safeParse({ ...baseBrief, focus: [] }).success);
  assert.equal(bugHuntProductionBrief.safeParse({ ...baseBrief, focus: ["functional", "functional"] }).success, false, "duplicate");
  assert.equal(bugHuntProductionBrief.safeParse({ ...baseBrief, focus: ["performance"] }).success, false, "foreign value");
  assert.equal(bugHuntProductionBrief.safeParse({ ...baseBrief, focus: [...BUG_HUNT_FOCUS, "functional"] }).success, false, "7 values");
  assert.equal(bugHuntBrief.safeParse({ ...baseBrief, startUrl: "https://example.com/", focus: [...BUG_HUNT_FOCUS] }).success, true);
  for (const options of [{ submitDummyData: true }, { submitDummyData: false }, {}, null, "x"]) {
    assert.equal(bugHuntProductionBrief.safeParse({ ...baseBrief, options }).success, false, JSON.stringify(options));
    assert.equal(bugHuntBrief.safeParse({ ...baseBrief, options }).success, false, JSON.stringify(options));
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

test("removed v2 surface: no origin-checks endpoint and no ORIGIN_NOT_TRUSTED error code", () => {
  assert.equal("originChecks" in BUG_HUNT_ENDPOINTS, false);
  assert.equal("ORIGIN_NOT_TRUSTED" in BUG_HUNT_ERRORS, false);
  assert.equal(BUG_HUNT_ERRORS.ORIGIN_NOT_ALLOWED, 403, "CSRF guard code is unrelated and stays");
});

// --- policy v3 --------------------------------------------------------------------------------

test("policy: dummy submit by default for non-production; permissions carry no record/prefix limits", () => {
  for (const environmentId of ["development", "staging", "other"]) {
    const run = mkRun({ ...dummyBrief, environmentId }, "bug-hunt-policy-v3");
    const policy = buildBugHuntPolicy(run, dummyAuth());
    assert.equal(policy.mode, "dummy_submit", environmentId);
    assert.equal(policy.version, "bug-hunt-policy-v3", environmentId);
    assert.equal(policy.sameOrigin, staging, environmentId);
    assert.deepEqual(policy.permissions, { submitDummyData: true, allowedOrigins: [staging], onCrossOriginRedirect: "stop" }, environmentId);
    assert.deepEqual(policy.forbiddenActions, [], environmentId);
    assert.deepEqual(policy.security, { passiveOnly: true, allowed: ["response_headers", "cookie_attributes", "visible_information"] });
    assert.equal(policy.instructionsCanOnlyRestrict, true);
    assert.equal(policy.snapshotPolicyVersion, "bug-hunt-policy-v3");
    assert.equal("maxSavedRecords" in policy.permissions, false);
    assert.equal("dummyDataPrefix" in policy.permissions, false);
    assert.equal("dummyEmailDomain" in policy.permissions, false);
    assert.equal("originCheck" in policy, false);
    assert.equal("forbidden" in policy, false);
    assert.equal("reporting" in policy, false);
  }
});

test("policy fails closed to read-only: production, legacy snapshot, missing/mismatched/readonly claim", () => {
  const cases: Array<[string, BugHuntProductionRun, BugHuntAuthorization | undefined | null]> = [
    ["production", mkRun({ ...dummyBrief, environmentId: "production" }, "bug-hunt-policy-v3"), dummyAuth()],
    ["policy v2 snapshot", mkRun({ ...dummyBrief, environmentId: "staging" }, "bug-hunt-policy-v2"), dummyAuth()],
    ["open-readonly-v1", mkRun(dummyBrief, "open-readonly-v1"), dummyAuth()],
    ["read-only-v1", mkRun(baseBrief, "read-only-v1"), undefined],
    ["fixture-v1", mkRun(baseBrief, "fixture-v1"), dummyAuth()],
    ["no claim", mkRun(dummyBrief, "bug-hunt-policy-v3"), undefined],
    ["null claim", mkRun(dummyBrief, "bug-hunt-policy-v3"), null],
    ["claim readonly", mkRun(dummyBrief, "bug-hunt-policy-v3"), readonlyAuth()],
    ["claim for another origin", mkRun(dummyBrief, "bug-hunt-policy-v3"), dummyAuth("https://other.example.com")],
    ["claim with null origin", mkRun(dummyBrief, "bug-hunt-policy-v3"), dummyAuth(null as unknown as string)],
  ];
  for (const [name, run, authorization] of cases) {
    const policy = buildBugHuntPolicy(run, authorization);
    assert.equal(policy.mode, "readonly", name);
    assert.equal(policy.version, "bug-hunt-policy-v3", name);
    assert.equal(policy.permissions.submitDummyData, false, name);
    assert.deepEqual(policy.permissions.allowedOrigins, [new URL(String(run.snapshot.brief.startUrl)).origin], name);
    assert.equal(policy.permissions.onCrossOriginRedirect, "stop", name);
    assert.deepEqual(policy.forbiddenActions, [], name);
    assert.equal(policy.snapshotPolicyVersion, run.snapshot.policyVersion, name);
  }
});

test("policy on a legacy snapshot without a brief is read-only, never a crash", () => {
  const run = mkRun({}, "open-readonly-v1");
  const policy = buildBugHuntPolicy(run, dummyAuth());
  assert.equal(policy.mode, "readonly");
  assert.equal(policy.sameOrigin, null);
  assert.deepEqual(policy.permissions.allowedOrigins, []);
});

test("dispatch payload: v3 policy, same-origin only, old fields intact, callback/report contract unchanged, signed, < 64 KiB", () => {
  const run = mkRun(dummyBrief, "bug-hunt-policy-v3");
  const dispatch = buildBugHuntDispatch("https://dashboard.example.com", webhook, run, dummyAuth(), 123000);
  const data = dispatch.payload.data;
  assert.equal(data.policy.mode, "dummy_submit");
  assert.equal(data.schemaVersion, 2);
  assert.deepEqual(data.focus, [...BUG_HUNT_FOCUS]);
  assert.equal(data.startUrl, staging + "/"); assert.equal(data.environment, "staging");
  assert.deepEqual(data.reportTemplate, BUG_HUNT_REPORT_TEMPLATE); assert.equal(data.reportTemplate.columns.length, 12);
  assert.equal(data.callback.token, bugHuntCallbackToken(webhook.callbackKeyMaterial, run.runId, run.snapshot.snapshotId));
  assert.equal(JSON.stringify(data).includes("options"), false, "no per-run opt-in is forwarded");
  assert.equal(data.policy.permissions.allowedOrigins[0], staging, "same-origin is the only navigation scope");
  assert.equal(dispatch.headers["x-openbot-signature"], signOpenBotWebhook(webhook.webhookSecret, "123", "qa-bug-hunt:" + run.runId, dispatch.bytes));
  assert.ok(dispatch.bytes.length < 65536, String(dispatch.bytes.length));
  assert.equal(buildBugHuntDispatch("https://dashboard.example.com", webhook, run, undefined, 123000).payload.data.policy.mode,
    "readonly", "builder defaults to read-only without a claim authorization");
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

test("dispatch() builds the policy from the claim mode, never from the brief", async t => {
  env(t);
  for (const [claimAuth, expected] of [[dummyAuth(), "dummy_submit"], [readonlyAuth(), "readonly"], [undefined, "readonly"]] as const) {
    const run = mkRun(dummyBrief, "bug-hunt-policy-v3"), sent: Array<{ data: { policy: { mode: string } } }> = [], calls: string[] = [];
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

test("start(): returns the started run with the dispatch status; a dispatch failure propagates", async t => {
  env(t);
  const run = mkRun(dummyBrief, "bug-hunt-policy-v3");
  const fetchMock = t.mock.method(globalThis, "fetch", async () => new Response(null, { status: 202 }));
  const started = { runId: run.runId, status: "scope_locked", snapshotId: run.snapshot.snapshotId, snapshotHash: run.snapshotHash, replay: false };
  const store = new BugHuntPersistentStore(fakeClient(run, async name => {
    if (name === "qa_bug_hunt_start") return { data: started };
    if (name === "qa_bug_hunt_claim_dispatch") return { data: { replay: false, attemptId: randomUUID(), status: "scope_locked",
      deliveryStatus: "sending", authorization: dummyAuth() } };
    return { data: { runId: run.runId, status: "dispatched", deliveryStatus: "accepted", replay: false } };
  }));
  const result = await store.start(randomUUID(), randomUUID(), 1, randomUUID());
  assert.equal(result.runId, run.runId); assert.equal(result.status, "dispatched"); assert.equal(result.deliveryStatus, "accepted");
  assert.equal(fetchMock.mock.callCount(), 1);
  const failing = new BugHuntPersistentStore(fakeClient(run, async name =>
    name === "qa_bug_hunt_start" ? { data: started } : { error: { code: "PT409", message: "ACTION_NOT_ALLOWED" } }));
  await assert.rejects(failing.start(randomUUID(), randomUUID(), 1, randomUUID()), (error: Fault) => error.code === "ACTION_NOT_ALLOWED" && error.status === 409);
});

test("POST /api/v1/bug-hunts/origin-checks is gone: 404 and no registry RPC", async t => {
  const origin = "https://dashboard.example.com", authOrigin = "https://fixture-auth.example.com", owner = randomUUID();
  const values = { NODE_ENV: "production", QA_APP_ORIGIN: origin, NEXT_PUBLIC_SUPABASE_URL: authOrigin,
    NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY: "sb_publishable_synthetic" } as Record<string, string>;
  const old = Object.fromEntries(Object.keys(values).map(key => [key, process.env[key]]));
  Object.assign(process.env, values); delete process.env.QA_BUG_HUNT_FIXTURE; delete process.env.QA_BUG_HUNT_PERSISTENCE_PREVIEW;
  t.after(() => { for (const [key, value] of Object.entries(old)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; } });
  const calls: string[] = [];
  t.mock.method(globalThis, "fetch", async (input: string | URL | Request) => {
    const u = new URL(input instanceof Request ? input.url : input);
    calls.push(u.pathname);
    if (u.pathname === "/auth/v1/user") return Response.json({ id: owner });
    if (u.pathname === "/rest/v1/qa_members") return Response.json([{ active: true }]);
    assert.fail("Unexpected request " + u.pathname);
  });
  const session = { access_token: "synthetic-a", refresh_token: "r", expires_at: Math.floor(Date.now() / 1000) + 3600, user: { id: owner } };
  const response = await handleBugHunt(new Request(origin + "/api/v1/bug-hunts/origin-checks", { method: "POST",
    headers: { host: new URL(origin).host, origin, "content-type": "application/json",
      cookie: "sb-fixture-auth-auth-token=base64-" + Buffer.from(JSON.stringify(session)).toString("base64url") },
    body: JSON.stringify({ startUrl: staging + "/" }) }));
  assert.equal(response.status, 404);
  assert.equal((await response.json()).error.code, "ROUTE_NOT_FOUND");
  assert.deepEqual(calls.filter(path => path.includes("rpc")), []);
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
