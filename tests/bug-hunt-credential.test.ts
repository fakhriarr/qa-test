import assert from "node:assert/strict";
import { createCipheriv, createDecipheriv, createHash, createPublicKey, generateKeyPairSync, privateDecrypt,
  publicEncrypt, randomBytes, randomUUID } from "node:crypto";
import { test, type TestContext } from "node:test";
import type { SupabaseClient } from "@supabase/supabase-js";
import { BUG_HUNT_ERRORS, bugHuntCredential, bugHuntDispatchCommand, bugHuntStartRequest,
  type BugHuntCredential, type BugHuntProductionRun } from "../src/contracts/bug-hunt";
import { readBugHuntCredentialConfig, readBugHuntWebhookConfig } from "../src/server/config";
import { buildBugHuntDispatch, bugHuntCallbackToken, sendBugHuntDispatch } from "../src/server/bug-hunt-webhook";
import { assertBugHuntCredential, BugHuntPersistentStore } from "../src/server/bug-hunt-persistence";
import { handleBugHunt } from "../src/server/bug-hunt-api";
import { Fault } from "../src/server/errors";
import { signOpenBotWebhook } from "../src/server/webhook";

const origin = "https://staging.example.com";
const otherOrigin = "https://other.example.com";
const username = "alice@example.test";
const password = "S3cret-Handoff-Passphrase!";

function keypair() {
  const { publicKey, privateKey } = generateKeyPairSync("rsa", { modulusLength: 3072 });
  const der = publicKey.export({ type: "spki", format: "der" }) as Buffer;
  return { privateKey, publicKey, der, publicKeyB64: der.toString("base64"), keyId: createHash("sha256").update(der).digest("hex").slice(0, 16) };
}
const keys = keypair();
const aad = (valueOrigin: string, envelopeId: string) => `qa-bug-hunt-credential-v1|${valueOrigin}|${envelopeId}`;

function seal(options: { origin?: string; issuedAt?: string; envelopeId?: string } = {}): BugHuntCredential {
  const valueOrigin = options.origin ?? origin, envelopeId = options.envelopeId ?? randomUUID();
  const issuedAt = options.issuedAt ?? new Date().toISOString();
  const aesKey = randomBytes(32), iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", aesKey, iv);
  cipher.setAAD(Buffer.from(aad(valueOrigin, envelopeId)));
  const plaintext = Buffer.from(JSON.stringify({ v: 1, origin: valueOrigin, envelopeId, issuedAt, username, password }));
  const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final(), cipher.getAuthTag()]);
  return { version: 1, envelopeId, keyId: keys.keyId, alg: "RSA-OAEP-3072+A256GCM", origin: valueOrigin, issuedAt,
    wrappedKey: publicEncrypt({ key: keys.publicKey, oaepHash: "sha256" }, aesKey).toString("base64"),
    iv: iv.toString("base64"), ciphertext: ciphertext.toString("base64") };
}

/** Reference consumer, as Jess must implement it: unwrap, verify AAD, parse, compare clear fields. */
function open(envelope: BugHuntCredential, privateKey = keys.privateKey, valueAad = aad(envelope.origin, envelope.envelopeId)) {
  const aesKey = privateDecrypt({ key: privateKey, oaepHash: "sha256" }, Buffer.from(envelope.wrappedKey, "base64"));
  const raw = Buffer.from(envelope.ciphertext, "base64");
  const decipher = createDecipheriv("aes-256-gcm", aesKey, Buffer.from(envelope.iv, "base64"));
  decipher.setAAD(Buffer.from(valueAad));
  decipher.setAuthTag(raw.subarray(-16));
  const clear = Buffer.concat([decipher.update(raw.subarray(0, -16)), decipher.final()]);
  return JSON.parse(clear.toString("utf8")) as { v: number; origin: string; envelopeId: string; issuedAt: string; username: string; password: string };
}

function withEnv(t: TestContext, values: Record<string, string | undefined>) {
  const saved = Object.fromEntries(Object.keys(values).map(key => [key, process.env[key]]));
  for (const [key, value] of Object.entries(values)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; }
  t.after(() => { for (const [key, value] of Object.entries(saved)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; } });
}
const handoffEnv = { QA_BUG_HUNT_CREDENTIAL_HANDOFF: "1", QA_BUG_HUNT_JESS_PUBLIC_KEY: keys.publicKeyB64, QA_BUG_HUNT_JESS_KEY_ID: keys.keyId };

// --- envelopes and the reference consumer ------------------------------------------------------

test("credential envelope roundtrips and the consumer rejects tamper, wrong AAD, expiry, replay and origin mismatch", () => {
  const envelope = seal();
  assert.deepEqual(open(envelope), { v: 1, origin, envelopeId: envelope.envelopeId, issuedAt: envelope.issuedAt, username, password });

  const tampered = structuredClone(envelope);
  const bytes = Buffer.from(tampered.ciphertext, "base64"); bytes[bytes.length - 18] ^= 1;
  tampered.ciphertext = bytes.toString("base64");
  assert.throws(() => open(tampered), "tampered ciphertext");

  const tagOnly = structuredClone(envelope);
  const tagBytes = Buffer.from(tagOnly.ciphertext, "base64"); tagBytes[tagBytes.length - 1] ^= 1;
  tagOnly.ciphertext = tagBytes.toString("base64");
  assert.throws(() => open(tagOnly), "tampered tag");

  assert.throws(() => open(envelope, keys.privateKey, aad(otherOrigin, envelope.envelopeId)), "wrong AAD");

  // Jess-side one-time and expiry rules (the dashboard stores no state).
  const used = new Set<string>();
  const accept = (value: BugHuntCredential & { expiresAt?: string; oneTime?: boolean }, now = Date.now()) => {
    if (value.oneTime !== true) throw new Error("oneTime");
    if (value.expiresAt && Date.parse(value.expiresAt) < now) throw new Error("expired");
    if (value.origin !== origin) throw new Error("origin");
    if (used.has(value.envelopeId)) throw new Error("replay");
    used.add(value.envelopeId);
  };
  accept({ ...envelope, expiresAt: new Date(Date.now() + 60_000).toISOString(), oneTime: true });
  assert.throws(() => accept({ ...envelope, expiresAt: new Date(Date.now() + 60_000).toISOString(), oneTime: true }), /replay/);
  assert.throws(() => accept({ ...seal(), expiresAt: new Date(Date.now() - 1).toISOString(), oneTime: true }), /expired/);
  assert.throws(() => accept({ ...seal({ origin: otherOrigin }), expiresAt: new Date(Date.now() + 60_000).toISOString(), oneTime: true }), /origin/);
});

test("credential contract is strict: unknown field, foreign alg, non-canonical origin, bad base64 and oversize rejected", () => {
  const envelope = seal();
  assert.ok(bugHuntCredential.safeParse(envelope).success);
  for (const bad of [
    { ...envelope, username }, { ...envelope, alg: "RSA-OAEP" }, { ...envelope, origin: origin + "/" },
    { ...envelope, origin: "http://staging.example.com" }, { ...envelope, origin: "https://staging.example.com:8443" },
    { ...envelope, origin: origin + "/?x=1" }, { ...envelope, keyId: "zz" }, { ...envelope, iv: "" },
    { ...envelope, ciphertext: "not base64" }, { ...envelope, version: 2 }, { ...envelope, envelopeId: "x" },
    { ...envelope, ciphertext: "A".repeat(4200) },
  ]) assert.equal(bugHuntCredential.safeParse(bad).success, false, JSON.stringify(bad).slice(0, 80));
  assert.ok(bugHuntStartRequest.safeParse({ revision: 1 }).success, "start without credential stays valid");
  assert.ok(bugHuntStartRequest.safeParse({ revision: 1, credential: envelope }).success);
  assert.equal(bugHuntStartRequest.safeParse({ revision: 1, credential: envelope, extra: 1 }).success, false);
  assert.ok(bugHuntDispatchCommand.safeParse({}).success, "dispatch body {} stays valid");
  assert.ok(bugHuntDispatchCommand.safeParse({ credential: envelope }).success);
  assert.equal(bugHuntDispatchCommand.safeParse({ credential: envelope, other: true }).success, false);
});

// --- server config and validation ---------------------------------------------------------------

test("handoff config is fail-closed: flag, RSA-3072 SPKI and derived keyId must all match", () => {
  const good = { QA_BUG_HUNT_CREDENTIAL_HANDOFF: "1", QA_BUG_HUNT_JESS_PUBLIC_KEY: keys.publicKeyB64, QA_BUG_HUNT_JESS_KEY_ID: keys.keyId };
  assert.deepEqual(readBugHuntCredentialConfig(good), { publicKey: keys.publicKeyB64, keyId: keys.keyId });
  assert.equal(readBugHuntCredentialConfig({ ...good, QA_BUG_HUNT_CREDENTIAL_HANDOFF: "0" }), null);
  assert.equal(readBugHuntCredentialConfig({ ...good, QA_BUG_HUNT_JESS_KEY_ID: "0".repeat(16) }), null);
  assert.equal(readBugHuntCredentialConfig({ ...good, QA_BUG_HUNT_JESS_PUBLIC_KEY: "not-base64" }), null);
  assert.equal(readBugHuntCredentialConfig({ ...good, QA_BUG_HUNT_JESS_PUBLIC_KEY: undefined }), null);
  const small = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const smallDer = small.publicKey.export({ type: "spki", format: "der" }) as Buffer;
  assert.equal(readBugHuntCredentialConfig({ ...good, QA_BUG_HUNT_JESS_PUBLIC_KEY: smallDer.toString("base64"),
    QA_BUG_HUNT_JESS_KEY_ID: createHash("sha256").update(smallDer).digest("hex").slice(0, 16) }), null, "2048-bit key refused");
});

test("server validation: disabled 409, unknown key, origin mismatch, production and expiry rejected without echoing", t => {
  withEnv(t, handoffEnv);
  const brief = { startUrl: origin + "/dashboard", environmentId: "staging" } as const;
  assert.doesNotThrow(() => assertBugHuntCredential(brief, seal()));
  const expected: Array<[string, () => void, number, string]> = [
    ["keyId", () => assertBugHuntCredential(brief, { ...seal(), keyId: "0".repeat(16) }), 422, "CREDENTIAL_KEY_MISMATCH"],
    ["origin", () => assertBugHuntCredential(brief, seal({ origin: otherOrigin })), 422, "CREDENTIAL_ORIGIN_MISMATCH"],
    ["production", () => assertBugHuntCredential({ ...brief, environmentId: "production" }, seal()), 422, "CREDENTIAL_ENV_NOT_ALLOWED"],
    ["expired", () => assertBugHuntCredential(brief, seal({ issuedAt: new Date(Date.now() - 61 * 60_000).toISOString() })), 422, "CREDENTIAL_EXPIRED"],
    ["future", () => assertBugHuntCredential(brief, seal({ issuedAt: new Date(Date.now() + 10 * 60_000).toISOString() })), 422, "CREDENTIAL_EXPIRED"],
  ];
  for (const [name, run, status, code] of expected) {
    assert.throws(run, (error: Fault) => {
      assert.equal(error.status, status, name);
      assert.equal(error.code, code, name);
      assert.ok(!error.message.includes("ciphertext") && !error.message.includes(username) && !error.message.includes(password), name);
      return true;
    });
    assert.equal(BUG_HUNT_ERRORS[code as keyof typeof BUG_HUNT_ERRORS], status);
  }
  withEnv(t, { ...handoffEnv, QA_BUG_HUNT_CREDENTIAL_HANDOFF: "0" });
  assert.throws(() => assertBugHuntCredential(brief, seal()), { status: 409, code: "CREDENTIAL_HANDOFF_DISABLED" });
  process.env.QA_BUG_HUNT_CREDENTIAL_HANDOFF = "1";
});

// --- dispatch payload ---------------------------------------------------------------------------

const webhook = readBugHuntWebhookConfig({ QA_BUG_HUNT_WEBHOOK_URL: "https://routine.example.com/hook",
  QA_BUG_HUNT_WEBHOOK_SECRET: "synthetic-test-signing-material" });
const runId = randomUUID(), snapshotId = randomUUID(), targetId = randomUUID();
const brief = { environmentId: "staging", startUrl: origin + "/", focus: ["functional"], prohibitions: [], instructions: "" } as const;
const run = { runId, status: "scope_locked", deliveryStatus: "not_sent", snapshotHash: "a".repeat(64),
  snapshot: { snapshotId, draftId: randomUUID(), revision: 1, createdAt: new Date().toISOString(), brief,
    policyVersion: "bug-hunt-policy-v3", targets: [{ id: targetId, kind: "page", parentId: null, label: "Home", url: brief.startUrl,
      locator: null, source: "manual", selected: true }] },
  artifact: null, result: null, error: null, version: 1, createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
} as unknown as BugHuntProductionRun;

test("dispatch carries the envelope only when provided, adds expiresAt/oneTime, is HMAC-signed and stays under 64 KiB", () => {
  const envelope = seal(), now = 123000;
  const plain = buildBugHuntDispatch("https://dashboard.example.com", webhook, run, undefined, now);
  assert.equal("credentials" in plain.payload.data, false, "no field without opt-in");
  assert.equal(JSON.stringify(plain.payload.data).includes(envelope.envelopeId), false);
  assert.deepEqual(buildBugHuntDispatch("https://dashboard.example.com", webhook, run, undefined, now).bytes, plain.bytes, "deterministic");

  const withCredential = buildBugHuntDispatch("https://dashboard.example.com", webhook, run, undefined, now, envelope);
  const data = withCredential.payload.data as unknown as { credentials: BugHuntCredential & { expiresAt: string; oneTime: boolean } };
  assert.deepEqual(data.credentials, { ...envelope, expiresAt: new Date(now + 30 * 60_000).toISOString(), oneTime: true });
  assert.equal(data.credentials.oneTime, true);
  assert.equal(withCredential.payload.data.schemaVersion, 2, "callback schema version is unchanged");
  assert.equal(withCredential.headers["x-openbot-signature"],
    signOpenBotWebhook(webhook.webhookSecret, "123", "qa-bug-hunt:" + runId, withCredential.bytes));
  assert.ok(withCredential.bytes.length < 65536);
  const text = withCredential.bytes.toString("utf8");
  assert.ok(!text.includes(username) && !text.includes(password), "no plaintext in the dispatch");
  assert.equal(withCredential.payload.data.callback.token, bugHuntCallbackToken(webhook.callbackKeyMaterial, runId, snapshotId));
});

test("sendBugHuntDispatch forwards the envelope; without it the request body is unchanged", async t => {
  withEnv(t, { QA_APP_ORIGIN: "https://dashboard.example.com", NEXT_PUBLIC_SUPABASE_URL: "https://fixture-auth.example.com",
    NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY: "sb_publishable_synthetic", QA_BUG_HUNT_WEBHOOK_URL: webhook.webhookUrl,
    QA_BUG_HUNT_WEBHOOK_SECRET: webhook.webhookSecret, ...handoffEnv });
  const bodies: string[] = [];
  t.mock.method(globalThis, "fetch", async (_url: unknown, init?: RequestInit) => {
    bodies.push(Buffer.from(init!.body as Uint8Array).toString("utf8"));
    return new Response(null, { status: 202 });
  });
  const envelope = seal();
  assert.equal((await sendBugHuntDispatch("https://dashboard.example.com", webhook, run, undefined, fetch, envelope)).outcome, "accepted");
  assert.equal((await sendBugHuntDispatch("https://dashboard.example.com", webhook, run)).outcome, "accepted");
  assert.equal("credentials" in JSON.parse(bodies[0]).data, true);
  assert.equal("credentials" in JSON.parse(bodies[1]).data, false);
});

// --- persistence and API ------------------------------------------------------------------------

function storeClient(row: Record<string, unknown>, rpc: (name: string) => Promise<{ data?: unknown; error?: unknown }>) {
  const calls: Array<{ kind: string; name: string; args: Record<string, unknown> }> = [];
  const chain: Record<string, unknown> = {};
  chain.eq = () => chain;
  chain.maybeSingle = async () => ({ data: row, error: null });
  const client = {
    from: () => ({ select: () => chain }),
    rpc: async (name: string, args: Record<string, unknown>) => {
      calls.push({ kind: "rpc", name, args });
      return rpc(name);
    },
  } as unknown as SupabaseClient;
  return { calls, client };
}

test("start/dispatch relay the envelope to the webhook and never write it to the database", async t => {
  withEnv(t, { QA_APP_ORIGIN: "https://dashboard.example.com", NEXT_PUBLIC_SUPABASE_URL: "https://fixture-auth.example.com",
    NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY: "sb_publishable_synthetic", QA_BUG_HUNT_WEBHOOK_URL: webhook.webhookUrl,
    QA_BUG_HUNT_WEBHOOK_SECRET: webhook.webhookSecret, ...handoffEnv });
  const envelope = seal();
  const bodies: Array<{ data: { credentials?: BugHuntCredential & { expiresAt: string; oneTime: boolean } } }> = [];
  t.mock.method(globalThis, "fetch", async (_url: unknown, init?: RequestInit) => {
    bodies.push(JSON.parse(Buffer.from(init!.body as Uint8Array).toString("utf8")));
    return new Response(null, { status: 202 });
  });
  const row = { run_id: runId, status: "scope_locked", delivery_status: "not_sent", result: null, last_error: null, version: 1,
    created_at: run.createdAt, updated_at: run.updatedAt, snapshot: { snapshot: run.snapshot, sha256: run.snapshotHash }, artifact: null };
  const { calls, client } = storeClient(row, async name => {
    if (name === "qa_bug_hunt_start") return { data: { runId, status: "scope_locked", snapshotId, snapshotHash: run.snapshotHash, replay: false } };
    if (name === "qa_bug_hunt_claim_dispatch") return { data: { attemptId: randomUUID(), replay: false, status: "scope_locked", deliveryStatus: "sending" } };
    return { data: { runId, status: "dispatched", deliveryStatus: "accepted", replay: false } };
  });
  const store = new BugHuntPersistentStore(client);
  const started = await store.start(randomUUID(), randomUUID(), 1, randomUUID(), envelope);
  assert.equal(started.deliveryStatus, "accepted");
  assert.equal(bodies.length, 1);
  assert.deepEqual(bodies[0].data.credentials, { ...envelope, expiresAt: bodies[0].data.credentials!.expiresAt, oneTime: true });

  const serialized = JSON.stringify(calls);
  for (const secret of [envelope.envelopeId, envelope.ciphertext, envelope.wrappedKey, username, password]) {
    assert.equal(serialized.includes(secret), false, "database calls carry no envelope or credential");
  }
  const startArgs = calls.find(call => call.name === "qa_bug_hunt_start")!.args;
  assert.deepEqual(Object.keys(startArgs).sort(), ["p_id", "p_key", "p_revision"]);
});

test("dispatch rejects a bad envelope before claiming; a replay start sends no credential", async t => {
  withEnv(t, { QA_APP_ORIGIN: "https://dashboard.example.com", NEXT_PUBLIC_SUPABASE_URL: "https://fixture-auth.example.com",
    NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY: "sb_publishable_synthetic", QA_BUG_HUNT_WEBHOOK_URL: webhook.webhookUrl,
    QA_BUG_HUNT_WEBHOOK_SECRET: webhook.webhookSecret, ...handoffEnv });
  const row = { run_id: runId, status: "scope_locked", delivery_status: "not_sent", result: null, last_error: null, version: 1,
    created_at: run.createdAt, updated_at: run.updatedAt, snapshot: { snapshot: run.snapshot, sha256: run.snapshotHash }, artifact: null };
  const claimed: string[] = [];
  const client = { from: () => ({ select: () => ({ eq: () => ({ eq: () => ({ maybeSingle: async () => ({ data: row, error: null }) }) }),
    maybeSingle: async () => ({ data: row, error: null }) }) }), rpc: async (name: string) => {
    claimed.push(name);
    if (name === "qa_bug_hunt_start") return { data: { runId, status: "scope_locked", snapshotId, snapshotHash: run.snapshotHash, replay: true } };
    return { data: { attemptId: randomUUID(), replay: false, status: "scope_locked", deliveryStatus: "sending" } };
  } } as unknown as SupabaseClient;
  const store = new BugHuntPersistentStore(client);
  await assert.rejects(store.dispatch(randomUUID(), runId, "retry", seal({ origin: otherOrigin })),
    { code: "CREDENTIAL_ORIGIN_MISMATCH", status: 422 });
  assert.deepEqual(claimed, [], "no claim before validation");
  await store.start(randomUUID(), randomUUID(), 1, randomUUID(), seal());
  assert.deepEqual(claimed, ["qa_bug_hunt_start"], "replay start has no dispatch, so no claim and no credential use");
});

const apiEnv = { NODE_ENV: "production", QA_APP_ORIGIN: "https://dashboard.example.com", NEXT_PUBLIC_SUPABASE_URL: "https://fixture-auth.example.com",
  NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY: "sb_publishable_synthetic", QA_BUG_HUNT_WEBHOOK_URL: webhook.webhookUrl,
  QA_BUG_HUNT_WEBHOOK_SECRET: webhook.webhookSecret, QA_BUG_HUNT_CREDENTIAL_HANDOFF: "1",
  QA_BUG_HUNT_JESS_PUBLIC_KEY: keys.publicKeyB64, QA_BUG_HUNT_JESS_KEY_ID: keys.keyId };

function api(t: TestContext, draftBrief: Record<string, unknown> = brief) {
  const owner = randomUUID(), bodies: string[] = [], rpcCalls: string[] = [];
  t.mock.method(globalThis, "fetch", async (input: string | URL | Request, init?: RequestInit) => {
    const u = new URL(input instanceof Request ? input.url : input);
    if (u.origin === new URL(webhook.webhookUrl).origin) { bodies.push(Buffer.from(init!.body as Uint8Array).toString("utf8")); return new Response(null, { status: 202 }); }
    assert.equal(u.origin, "https://fixture-auth.example.com");
    if (u.pathname === "/auth/v1/user") return Response.json({ id: owner });
    if (u.pathname === "/rest/v1/qa_members") return Response.json([{ active: true }]);
    if (u.pathname === "/rest/v1/qa_bug_hunt_drafts") return Response.json({ draft_id: run.snapshot.draftId, revision: 1, brief: draftBrief, targets: [] });
    if (u.pathname === "/rest/v1/qa_bug_hunt_runs") return Response.json({ run_id: runId, status: "scope_locked", delivery_status: "not_sent",
      result: null, last_error: null, version: 1, created_at: run.createdAt, updated_at: run.updatedAt,
      snapshot: { snapshot: run.snapshot, sha256: run.snapshotHash }, artifact: null });
    if (u.pathname.startsWith("/rest/v1/rpc/")) {
      const name = u.pathname.split("/").at(-1)!; rpcCalls.push(name);
      if (name === "qa_bug_hunt_start") return Response.json({ runId, status: "scope_locked", snapshotId, snapshotHash: run.snapshotHash, replay: false });
      if (name === "qa_bug_hunt_claim_dispatch") return Response.json({ attemptId: randomUUID(), replay: false, status: "scope_locked", deliveryStatus: "sending" });
      if (name === "qa_bug_hunt_record_webhook_outcome") return Response.json({ runId, status: "dispatched", deliveryStatus: "accepted", replay: false });
    }
    assert.fail("Unexpected request " + u.pathname);
  });
  const call = (method: string, body?: unknown) => {
    const session = { access_token: "synthetic-a", refresh_token: "r", expires_at: Math.floor(Date.now() / 1000) + 3600, user: { id: owner } };
    return handleBugHunt(new Request("https://dashboard.example.com/api/v1/bug-hunts/drafts/" + run.snapshot.draftId + "/runs", { method,
      headers: { host: "dashboard.example.com", origin: "https://dashboard.example.com", "content-type": "application/json",
        "idempotency-key": randomUUID(), cookie: "sb-fixture-auth-auth-token=base64-" + Buffer.from(JSON.stringify(session)).toString("base64url") },
      body: body === undefined ? undefined : JSON.stringify(body) }));
  };
  return { owner, bodies, rpcCalls, call };
}

test("API start accepts the envelope, forwards it once and never echoes it in errors", async t => {
  withEnv(t, apiEnv);
  const { bodies, call } = api(t);
  const envelope = seal();
  const started = await call("POST", { revision: 1, credential: envelope });
  assert.equal(started.status, 201, JSON.stringify(await started.clone().json()));
  assert.equal(bodies.length, 1);
  const dispatched = JSON.parse(bodies[0]).data;
  assert.equal(dispatched.credentials.envelopeId, envelope.envelopeId);
  assert.equal(dispatched.credentials.oneTime, true);
  assert.ok(!bodies[0].includes(username) && !bodies[0].includes(password));

  const unknown = await call("POST", { revision: 1, credential: { ...envelope, username } });
  assert.equal(unknown.status, 400);
  const text = JSON.stringify(await unknown.json());
  assert.equal(text.includes(envelope.ciphertext), false);
  assert.equal(text.includes(username), false);
});

test("API refuses the envelope when handoff is off (409) or the draft is production (422), without starting a run", async t => {
  withEnv(t, { ...apiEnv, QA_BUG_HUNT_CREDENTIAL_HANDOFF: "0" });
  const off = api(t);
  const refused = await off.call("POST", { revision: 1, credential: seal() });
  assert.equal(refused.status, 409);
  assert.equal((await refused.json()).error.code, "CREDENTIAL_HANDOFF_DISABLED");
  assert.deepEqual(off.rpcCalls, [], "no start RPC when the feature is off");

  withEnv(t, apiEnv);
  const production = api(t, { ...brief, environmentId: "production" });
  const denied = await production.call("POST", { revision: 1, credential: seal() });
  assert.equal(denied.status, 422);
  assert.equal((await denied.json()).error.code, "CREDENTIAL_ENV_NOT_ALLOWED");
  assert.deepEqual(production.rpcCalls, []);
});
