import "./only";
import { createHmac } from "node:crypto";
import type { SupabaseClient } from "@supabase/supabase-js";
import type { ScanCommand, ScanUpdate } from "../contracts/hunt-scan";
import { scanUpdate, type RequestScanSource, type RequestScanUpdate } from "../contracts/hunt-scan";
import { requestUrl, scopeUrl } from "../contracts/requests";
import { requestScanDeepScanEnabled } from "./config";
import { discoverLinks, postDeepScan, readDeepScanConfig, type DeepScanConfig } from "./discovery";
import { assert, Fault } from "./errors";
import { scanOfflineFault, scanRefusalFault } from "./hunt-scan";
import { readDraftForScan } from "./requests";
import { readScanImportLinks } from "./scan-import";
import { claimScan, releaseScan, touchScan } from "./scan-quota";
import { postScanWithRetry } from "./scan-retry";

export type RequestScanDeps = {
  enabled: () => boolean;
  config: () => DeepScanConfig | null;
  post: typeof postDeepScan;
  discover: typeof discoverLinks;
  imported: typeof readScanImportLinks;
  retryDelayMs: number;
};
const defaults: RequestScanDeps = {
  enabled: () => requestScanDeepScanEnabled(),
  config: () => readDeepScanConfig(),
  post: postDeepScan,
  discover: discoverLinks,
  imported: readScanImportLinks,
  retryDelayMs: 1000,
};

export async function requestScan(client: SupabaseClient, ownerId: string, draftId: string, command: ScanCommand,
  overrides: Partial<RequestScanDeps> = {}): Promise<RequestScanUpdate> {
  const deps = { ...defaults, ...overrides };
  const draft = await readDraftForScan(client, draftId);
  const { revision, scanId } = command;
  if (draft.revision !== revision) throw revisionConflict();
  const target = requestUrl.safeParse(draft.data.targetUrl);
  if (!target.success) throw new Fault(422, "SCAN_TARGET", "Isi URL awal HTTPS yang valid sebelum memindai.");
  const url = new URL(target.data).href, origin = new URL(url).origin;

  // Bookmarklet inventory wins for Cloudflare-challenged targets, exactly like Bug Hunt and /discovery.
  if (command.action === "begin") {
    const imported = await deps.imported(client, url).catch(() => null);
    if (imported) return finished(scanId, revision, "scan-import", imported, ["imported"]);
  }

  const config = deps.config();
  if (!deps.enabled() || !config || config.secret.length < 32) {
    // Never fall back on a resume: credentials must not travel to a different path.
    if (command.action === "resume") throw scanOfflineFault();
    if (command.action === "cancel") return cancelled(scanId, revision);
    return fallback(client, deps, url, scanId, revision);
  }

  if (command.action === "begin") claimScan(ownerId, scanId);
  else touchScan(ownerId, scanId);

  let update: ScanUpdate;
  try {
    update = await advance(ownerId, draftId, url, command, config, deps);
  } catch (error) {
    releaseScan(ownerId, scanId);
    if (command.action === "resume") throw error;
    if (command.action === "cancel" && error instanceof Fault) return cancelled(scanId, revision);
    if (error instanceof Fault && error.code === "SCAN_UNAVAILABLE") return fallback(client, deps, url, scanId, revision);
    throw error;
  }
  if (update.status === "finished" || update.status === "cancelled") releaseScan(ownerId, scanId);

  // The draft may have changed while the worker ran. Its revision/URL is the binding for this scan.
  let changed = false;
  try {
    const current = await readDraftForScan(client, draftId);
    changed = current.revision !== revision || current.data.targetUrl !== draft.data.targetUrl;
  } catch { changed = true; }
  if (changed) {
    await advance(ownerId, draftId, url, { action: "cancel", revision, scanId }, config, deps).catch(() => {});
    releaseScan(ownerId, scanId);
    throw revisionConflict();
  }
  return view(update, "deep-scan", command.action === "cancel" ? [] : candidates(update.targets, origin));
}

async function advance(owner: string, draft: string, url: string, command: ScanCommand, config: DeepScanConfig,
  deps: RequestScanDeps): Promise<ScanUpdate> {
  const scope = createHmac("sha256", config.secret)
    .update(JSON.stringify(["qa-request-scan-v1", owner, draft, command.revision, url])).digest("hex");
  const payload = { scope, url, command };
  const response = await postScanWithRetry(request => deps.post(config, request), payload, deps.retryDelayMs)
    .catch(() => { throw scanOfflineFault(); });
  if (!response.ok) throw scanRefusalFault(response.status);
  const parsed = scanUpdate.safeParse(await response.json().catch(() => null));
  if (!parsed.success || !consistent(parsed.data, command, new URL(url).origin)) throw scanOfflineFault();
  return parsed.data;
}

function consistent(result: ScanUpdate, command: ScanCommand, origin: string) {
  if (result.scanId !== command.scanId || result.revision !== command.revision ||
      (result.status === "login") !== Boolean(result.publicKey) ||
      (result.status !== "finished" && result.targets.length)) return false;
  for (const item of result.targets) {
    if (item.source !== "scan" || !candidateUrl(item.url, origin)) return false;
  }
  return true;
}

/** Same-origin HTTPS URL that fits the stored scope contract; fragments are allowed, credentials are not. */
function candidateUrl(raw: string, origin: string): URL | null {
  try {
    const url = new URL(raw);
    if (url.origin !== origin || url.protocol !== "https:" || url.username || url.password) return null;
    return scopeUrl.safeParse(raw).success ? url : null;
  } catch { return null; }
}

function candidates(targets: ScanUpdate["targets"], origin: string): string[] {
  const unique = new Set<string>();
  for (const item of targets) {
    const url = candidateUrl(item.url, origin);
    if (url) unique.add(url.href);
    if (unique.size >= 100) break;
  }
  return [...unique];
}

function view(update: ScanUpdate, source: RequestScanSource, list: string[]): RequestScanUpdate {
  return { scanId: update.scanId, revision: update.revision, status: update.status,
    ...(update.reason ? { reason: update.reason } : {}),
    ...(update.publicKey ? { publicKey: update.publicKey } : {}),
    stats: update.stats, reasons: update.reasons, source, candidates: list };
}

function finished(scanId: string, revision: number, source: RequestScanSource, raw: string[], reasons: RequestScanUpdate["reasons"]): RequestScanUpdate {
  const origin = raw.length ? new URL(raw[0]).origin : null;
  const list = origin ? [...new Set(raw.map(value => candidateUrl(value, origin)).filter((url): url is URL => Boolean(url))
    .map(url => url.href))].slice(0, 100) : [];
  const visited = list.length ? 1 : 0;
  return { scanId, revision, status: "finished", stats: { discovered: list.length, visited, skipped: list.length - visited },
    reasons, source, candidates: list };
}

function cancelled(scanId: string, revision: number): RequestScanUpdate {
  return { scanId, revision, status: "cancelled", stats: { discovered: 0, visited: 0, skipped: 0 },
    reasons: ["cancelled"], source: "discovery", candidates: [] };
}

async function fallback(client: SupabaseClient, deps: RequestScanDeps, url: string, scanId: string, revision: number): Promise<RequestScanUpdate> {
  const imported = await deps.imported(client, url).catch(() => null);
  if (imported) return finished(scanId, revision, "scan-import", imported, ["imported"]);
  const links = await deps.discover(url);
  return finished(scanId, revision, "discovery", links, ["fallback"]);
}

function revisionConflict() {
  return new Fault(409, "REVISION_CONFLICT", "Draf berubah saat scan berlangsung. Muat ulang lalu pindai lagi.");
}
