import "./only";
import { createHash, createPublicKey, hkdfSync } from "node:crypto";
import { Fault } from "./errors";
export type AppConfig = { supabaseUrl: string; publishableKey: string; origin: string };
export type WebhookConfig = { webhookUrl: string; webhookSecret: string; callbackKeyMaterial: Uint8Array };
export type CredentialHandoffConfig = { publicKey: string; keyId: string };
export function readConfig(env: Record<string, string | undefined> = process.env): AppConfig {
  const fail = () => new Fault(503, "SETUP_REQUIRED", "Konfigurasi Supabase dan origin aplikasi belum siap. Hubungi operator.");
  const { NEXT_PUBLIC_SUPABASE_URL: rawUrl, NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY: key, QA_APP_ORIGIN: rawOrigin } = env;
  if (!rawUrl || !key || !rawOrigin) throw fail();
  try {
    const url = new URL(rawUrl), origin = new URL(rawOrigin);
    if (url.protocol !== "https:" || url.pathname !== "/" || url.username || url.password || url.search || url.hash || url.hostname === "supabase.com") throw fail();
    if (origin.protocol !== "https:" || origin.origin !== rawOrigin || origin.username || origin.password || origin.search || origin.hash) throw fail();
    // Only the current publishable key format is accepted; no secret/admin JWT key in runtime.
    if (!/^sb_publishable_[A-Za-z0-9_-]+$/.test(key)) throw fail();
    return { supabaseUrl: url.origin, publishableKey: key, origin: origin.origin };
  } catch { throw fail(); }
}
export function readWebhookConfig(env: Record<string, string | undefined> = process.env): WebhookConfig {
  const fail = () => new Fault(503, "WEBHOOK_UNCONFIGURED", "Konfigurasi webhook QA belum siap di server. Hubungi operator.");
  const { QA_WEBHOOK_URL: rawWebhookUrl, QA_WEBHOOK_SECRET: webhookSecret, QA_CALLBACK_SECRET: callbackSecret } = env;
  if (!rawWebhookUrl || /\s/.test(rawWebhookUrl) || !webhookSecret || !webhookSecret.trim()) throw fail();
  let parsed: URL;
  try { parsed = new URL(rawWebhookUrl); }
  catch { throw fail(); }
  if (parsed.protocol !== "https:" || !parsed.hostname || parsed.username || parsed.password || parsed.search || parsed.hash) throw fail();
  const callbackKeyMaterial = callbackSecret && callbackSecret.trim().length > 0
    ? new Uint8Array(Buffer.from(callbackSecret, "utf8"))
    : new Uint8Array(hkdfSync(
        "sha256",
        Buffer.from(webhookSecret, "utf8"),
        "qa-dashboard:callback-subkey-salt:v1",
        "qa-dashboard:callback-key-material:v1",
        32,
      ));
  return { webhookUrl: parsed.toString(), webhookSecret, callbackKeyMaterial };
}

export function readBugHuntWebhookConfig(env: Record<string, string | undefined> = process.env): WebhookConfig {
  const config = readWebhookConfig({
    QA_WEBHOOK_URL: env.QA_BUG_HUNT_WEBHOOK_URL,
    QA_WEBHOOK_SECRET: env.QA_BUG_HUNT_WEBHOOK_SECRET,
    QA_CALLBACK_SECRET: env.QA_BUG_HUNT_CALLBACK_SECRET,
  });
  if (!env.QA_BUG_HUNT_CALLBACK_SECRET?.trim()) config.callbackKeyMaterial = new Uint8Array(hkdfSync(
    "sha256", Buffer.from(config.webhookSecret), "qa-bug-hunt:callback-subkey-salt:v1", "qa-bug-hunt:callback-key-material:v1", 32,
  ));
  return config;
}

// Bookmarklet scan-import token; feature flag for Deep Scan on Generate Test Case, independent of Bug Hunt.
export function readScanImportToken(env: Record<string, string | undefined> = process.env): string | null {
  const token = env.QA_SCAN_IMPORT_TOKEN?.trim();
  return token && /^[A-Za-z0-9_-]{16,128}$/.test(token) ? token : null;
}
export const requestScanDeepScanEnabled = (env: Record<string, string | undefined> = process.env) => env.QA_REQUEST_SCAN_DEEP_SCAN === "1";

// Public half of Jess's credential key. Anything invalid, missing or disabled degrades to null (fail closed):
// the handoff is then refused with CREDENTIAL_HANDOFF_DISABLED instead of breaking the page or dispatch.
export function readBugHuntCredentialConfig(env: Record<string, string | undefined> = process.env): CredentialHandoffConfig | null {
  if (env.QA_BUG_HUNT_CREDENTIAL_HANDOFF !== "1") return null;
  const publicKey = env.QA_BUG_HUNT_JESS_PUBLIC_KEY?.replace(/\s+/g, "");
  const wanted = env.QA_BUG_HUNT_JESS_KEY_ID?.trim().toLowerCase();
  if (!publicKey || !wanted || !/^[0-9a-f]{8,32}$/.test(wanted)) return null;
  try {
    const der = Buffer.from(publicKey, "base64");
    if (!der.length) return null;
    const key = createPublicKey({ key: der, format: "der", type: "spki" });
    if (key.asymmetricKeyType !== "rsa" || key.asymmetricKeyDetails?.modulusLength !== 3072) return null;
    const keyId = createHash("sha256").update(der).digest("hex").slice(0, 16);
    return keyId === wanted ? { publicKey, keyId } : null;
  } catch { return null; }
}

export function readBugHuntProofKey(env: Record<string, string | undefined> = process.env): Buffer {
  const value = env.QA_BUG_HUNT_PROOF_CAPABILITY_SECRET;
  if (value && /^[A-Za-z0-9_-]{42}[AEIMQUYcgkosw048]$/.test(value)) {
    const key = Buffer.from(value, "base64url");
    if (key.length === 32 && key.toString("base64url") === value) return key;
  }
  throw new Fault(503, "PROOF_STORAGE_UNAVAILABLE", "Layanan gambar bukti belum tersedia.");
}
