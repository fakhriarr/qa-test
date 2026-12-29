// One-time credential handoff from the Bug Hunt dashboard to Jess (design T-BH-16, option 1).
// The browser seals username/password to Jess's public key; the dashboard only relays the ciphertext.
// Keep this module free of React so the crypto helpers stay unit-testable.

export type CredentialHandoffConfig = { enabled: true; publicKey: string; keyId: string };

export type CredentialEnvelope = {
  version: 1;
  envelopeId: string;
  keyId: string;
  alg: "RSA-OAEP-3072+A256GCM";
  origin: string;
  issuedAt: string;
  wrappedKey: string;
  iv: string;
  ciphertext: string;
};

export const CREDENTIAL_HANDOFF_TTL_MS = 60 * 60 * 1000;
export const CREDENTIAL_HANDOFF_AAD_PREFIX = "qa-bug-hunt-credential-v1";

// Canonical https origin: no userinfo, port, query or fragment. Anything else cannot carry a handoff.
export function canonicalHttpsOrigin(value: string): string | null {
  try {
    const url = new URL(value.trim());
    if (url.protocol !== "https:" || url.username || url.password || url.port || url.search || url.hash) return null;
    return url.origin;
  } catch {
    return null;
  }
}

const bytesToBase64 = (bytes: Uint8Array) => btoa(String.fromCharCode(...bytes));
const base64ToBytes = (value: string) => Uint8Array.from(atob(value), char => char.charCodeAt(0));
const randomBytes = (length: number) => {
  const bytes = new Uint8Array(length);
  crypto.getRandomValues(bytes);
  return bytes;
};

export function credentialHandoffAad(origin: string, envelopeId: string) {
  return new TextEncoder().encode(`${CREDENTIAL_HANDOFF_AAD_PREFIX}|${origin}|${envelopeId}`);
}

export function credentialHandoffPlaintext(input: {
  origin: string; envelopeId: string; issuedAt: string; username: string; password: string;
}) {
  return new TextEncoder().encode(JSON.stringify({
    v: 1, origin: input.origin, envelopeId: input.envelopeId, issuedAt: input.issuedAt,
    username: input.username, password: input.password,
  }));
}

// Hybrid seal: random AES-256-GCM key encrypts the credentials; RSA-OAEP wraps that key to Jess.
export async function sealCredentialEnvelope(publicKeyBase64: string, keyId: string, input: {
  origin: string; username: string; password: string; envelopeId?: string; issuedAt?: string; now?: number;
}): Promise<CredentialEnvelope> {
  const envelopeId = input.envelopeId ?? crypto.randomUUID();
  const issuedAt = input.issuedAt ?? new Date(input.now ?? Date.now()).toISOString();
  const rawKey = randomBytes(32);
  const iv = randomBytes(12);
  const clear = credentialHandoffPlaintext({ origin: input.origin, envelopeId, issuedAt,
    username: input.username, password: input.password });
  try {
    const aesKey = await crypto.subtle.importKey("raw", rawKey, { name: "AES-GCM" }, false, ["encrypt"]);
    const ciphertext = await crypto.subtle.encrypt(
      { name: "AES-GCM", iv, additionalData: credentialHandoffAad(input.origin, envelopeId) }, aesKey, clear);
    const rsaKey = await crypto.subtle.importKey("spki", base64ToBytes(publicKeyBase64),
      { name: "RSA-OAEP", hash: "SHA-256" }, false, ["encrypt"]);
    const wrappedKey = await crypto.subtle.encrypt({ name: "RSA-OAEP" }, rsaKey, rawKey);
    return {
      version: 1, envelopeId, keyId, alg: "RSA-OAEP-3072+A256GCM", origin: input.origin, issuedAt,
      wrappedKey: bytesToBase64(new Uint8Array(wrappedKey)), iv: bytesToBase64(iv),
      ciphertext: bytesToBase64(new Uint8Array(ciphertext)),
    };
  } finally {
    rawKey.fill(0);
    clear.fill(0);
  }
}

// The checkbox may only offer an envelope that is enabled, unexpired, sealed for this exact origin/key,
// and for a non-production environment.
export function handoffActive(envelope: CredentialEnvelope | null, config: CredentialHandoffConfig | null | undefined,
  startUrl: string, environmentId: string, now = Date.now()): envelope is CredentialEnvelope {
  if (!envelope || !config?.enabled) return false;
  if (environmentId === "production") return false;
  if (envelope.keyId !== config.keyId) return false;
  const origin = canonicalHttpsOrigin(startUrl);
  if (!origin || envelope.origin !== origin) return false;
  const issuedAt = Date.parse(envelope.issuedAt);
  if (!Number.isFinite(issuedAt)) return false;
  const age = now - issuedAt;
  return age >= -60_000 && age <= CREDENTIAL_HANDOFF_TTL_MS;
}
