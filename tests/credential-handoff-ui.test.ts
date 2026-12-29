import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { constants, createDecipheriv, generateKeyPairSync, privateDecrypt } from "node:crypto";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { bugHuntClient } from "../src/components/bug-hunt-client";
import BugHuntWorkspace from "../src/components/bug-hunt-workspace";
import {
  canonicalHttpsOrigin, CREDENTIAL_HANDOFF_AAD_PREFIX, CREDENTIAL_HANDOFF_TTL_MS, credentialHandoffAad,
  handoffActive, sealCredentialEnvelope, type CredentialEnvelope, type CredentialHandoffConfig,
} from "../src/components/bug-hunt-credential";

const origin = "https://staging.contoh.id";
const url = origin + "/";
const username = "qa-user@example.com";
const password = "Rahasia-Uji-123!";
const keyPair = generateKeyPairSync("rsa", { modulusLength: 3072 });
const publicKey = keyPair.publicKey.export({ type: "spki", format: "der" }).toString("base64");
const config: CredentialHandoffConfig = { enabled: true, publicKey, keyId: "9f2c1a7b4e6d8031" };

function decrypt(envelope: CredentialEnvelope, aad: Buffer, privateKey = keyPair.privateKey) {
  const rawKey = privateDecrypt({ key: privateKey, padding: constants.RSA_PKCS1_OAEP_PADDING, oaepHash: "sha256" },
    Buffer.from(envelope.wrappedKey, "base64"));
  const ciphertext = Buffer.from(envelope.ciphertext, "base64");
  const decipher = createDecipheriv("aes-256-gcm", rawKey, Buffer.from(envelope.iv, "base64"));
  decipher.setAAD(aad);
  decipher.setAuthTag(ciphertext.subarray(ciphertext.length - 16));
  const clear = Buffer.concat([decipher.update(ciphertext.subarray(0, ciphertext.length - 16)), decipher.final()]);
  return { rawKey, clear };
}

const envelopeFor = (extra: Partial<CredentialEnvelope> = {}): CredentialEnvelope => ({
  version: 1, envelopeId: crypto.randomUUID(), keyId: config.keyId, alg: "RSA-OAEP-3072+A256GCM",
  origin, issuedAt: new Date().toISOString(), wrappedKey: "a", iv: "b", ciphertext: "c", ...extra,
});

test("seal hybrid: envelope Jess dapat didekripsi, memuat kredensial, dan ciphertext tidak membocorkan plaintext", async () => {
  const fixedNow = Date.parse("2026-12-29T08:00:00.000Z");
  const envelope = await sealCredentialEnvelope(publicKey, config.keyId, { origin, username, password, now: fixedNow });
  assert.equal(envelope.version, 1);
  assert.equal(envelope.alg, "RSA-OAEP-3072+A256GCM");
  assert.equal(envelope.keyId, config.keyId);
  assert.equal(envelope.origin, origin);
  assert.equal(envelope.issuedAt, new Date(fixedNow).toISOString());
  assert.match(envelope.envelopeId, /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
  assert.equal(Buffer.from(envelope.wrappedKey, "base64").length, 384);
  assert.equal(Buffer.from(envelope.iv, "base64").length, 12);
  for (const secret of [username, password]) {
    assert.equal(JSON.stringify(envelope).includes(secret), false);
    assert.equal(Buffer.from(envelope.ciphertext, "base64").toString("utf8").includes(secret), false);
  }

  const aad = Buffer.from(`${CREDENTIAL_HANDOFF_AAD_PREFIX}|${origin}|${envelope.envelopeId}`);
  const { rawKey, clear } = decrypt(envelope, aad);
  assert.equal(rawKey.length, 32);
  assert.deepEqual(JSON.parse(clear.toString("utf8")), {
    v: 1, origin, envelopeId: envelope.envelopeId, issuedAt: envelope.issuedAt, username, password,
  });
  // AAD salah atau ciphertext diubah harus gagal autentikasi.
  assert.throws(() => decrypt(envelope, Buffer.from("qa-bug-hunt-credential-v1|https://lain.contoh.id|" + envelope.envelopeId)));
  const tamperedBytes = Uint8Array.from(Buffer.from(envelope.ciphertext, "base64"));
  tamperedBytes[tamperedBytes.length - 1] ^= 1;
  const tampered = { ...envelope, ciphertext: Buffer.from(tamperedBytes).toString("base64") };
  assert.throws(() => decrypt(tampered, aad));
});

test("handoff hanya aktif untuk origin/key yang sama, non-production, dan belum kedaluwarsa", () => {
  assert.equal(canonicalHttpsOrigin(url), origin);
  assert.equal(canonicalHttpsOrigin("https://staging.contoh.id:8443/"), null);
  assert.equal(canonicalHttpsOrigin("http://staging.contoh.id/"), null);
  assert.equal(canonicalHttpsOrigin("https://user:pw@staging.contoh.id/"), null);
  assert.equal(canonicalHttpsOrigin("https://staging.contoh.id/?x=1"), null);
  assert.equal(canonicalHttpsOrigin("bukan url"), null);
  assert.equal(new TextDecoder().decode(credentialHandoffAad(origin, "id")), `${CREDENTIAL_HANDOFF_AAD_PREFIX}|${origin}|id`);

  const now = Date.parse("2026-12-29T09:00:00.000Z");
  const envelope = envelopeFor({ issuedAt: new Date(now - 60_000).toISOString() });
  for (const environmentId of ["development", "staging", "other"]) {
    assert.equal(handoffActive(envelope, config, url, environmentId, now), true, environmentId);
  }
  assert.equal(handoffActive(envelope, config, url, "production", now), false);
  assert.equal(handoffActive(envelope, config, "https://lain.contoh.id/", "staging", now), false);
  assert.equal(handoffActive(envelope, { ...config, keyId: "lain" }, url, "staging", now), false);
  assert.equal(handoffActive(envelope, null, url, "staging", now), false);
  assert.equal(handoffActive(null, config, url, "staging", now), false);
  assert.equal(handoffActive(envelope, config, url, "staging", now + CREDENTIAL_HANDOFF_TTL_MS + 1), false);
});

test("client mengirim credential hanya bila diberikan, dan body lama tetap valid", async () => {
  const original = globalThis.fetch;
  const calls: Array<{ url: string; init?: RequestInit }> = [];
  globalThis.fetch = async (input, init) => {
    calls.push({ url: String(input), init });
    return Response.json({ runId: crypto.randomUUID(), status: "handoff_pending", snapshotId: crypto.randomUUID(),
      snapshotHash: "a".repeat(64), replay: false, deliveryStatus: "accepted" });
  };
  const credential = envelopeFor();
  try {
    const signal = new AbortController().signal;
    await bugHuntClient.startRun("draft", 4, crypto.randomUUID(), signal, credential);
    assert.deepEqual(JSON.parse(String(calls.at(-1)!.init?.body)), { revision: 4, credential });
    await bugHuntClient.startRun("draft", 4, crypto.randomUUID(), signal);
    assert.deepEqual(JSON.parse(String(calls.at(-1)!.init?.body)), { revision: 4 });
    await bugHuntClient.dispatch!("run", "retry", signal, credential);
    assert.ok(calls.at(-1)!.url.endsWith("/retry"));
    assert.deepEqual(JSON.parse(String(calls.at(-1)!.init?.body)), { credential });
    await bugHuntClient.dispatch!("run", "reconcile", signal);
    assert.equal(calls.at(-1)!.init?.body, "{}");
  } finally { globalThis.fetch = original; }
});

test("UI: opt-in default mati, hanya dirender dengan envelope aktif, dan status tidak memuat username", () => {
  const source = (file: string) => readFileSync(new URL(file, import.meta.url), "utf8");
  const workspace = source("../src/components/bug-hunt-workspace.tsx");
  assert.match(workspace, /const \[sendCredential, setSendCredential\] = useState\(false\)/);
  assert.match(workspace, /\{handoffOffer && \(/);
  assert.match(workspace, /Kirim login ini ke Jess \(sekali pakai, terenkripsi\)/);
  assert.match(workspace, /Login terenkripsi terkirim ke Jess\./);
  assert.match(workspace, /useRef<CredentialEnvelope \| null>\(null\)/);
  assert.match(workspace, /CREDENTIAL_HANDOFF_TTL_MS/);
  assert.doesNotMatch(workspace, /localStorage|sessionStorage|console\.log/);

  const progress = source("../src/components/hunt-scan-progress.tsx");
  assert.match(progress, /sealCredentialEnvelope/);
  assert.match(progress, /onHandoff\?\.\(handoffEnvelope\)/);
  // Envelope Jess tidak pernah masuk ke payload scan (keputusan hanya membawa envelope worker).
  assert.match(progress, /decide\(\{ action: "resume", envelope \}\)/);
  assert.doesNotMatch(progress, /decide\(\{ action: "resume", envelope: handoffEnvelope/);
  assert.match(progress, /clear\.fill\(0\)/);

  const markup = renderToStaticMarkup(createElement(BugHuntWorkspace, {
    client: bugHuntClient, environments: [{ environmentId: "staging", name: "Staging" }], credentialHandoff: config,
  }));
  assert.equal(markup.includes("Kirim login ini ke Jess"), false, "checkbox tidak tampil tanpa envelope");
  assert.equal(markup.includes(username), false);
});
