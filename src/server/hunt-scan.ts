import "./only";
import { createHmac } from "node:crypto";
import { bugHuntPublicUrl, type BugHuntScan, type BugHuntTarget } from "../contracts/bug-hunt";
import { type ScanCommand, scanUpdate, type ScanUpdate } from "../contracts/hunt-scan";
import type { BugHuntPersistentStore } from "./bug-hunt-persistence";
import { postDeepScan, readDeepScanConfig } from "./discovery";
import { assert, Fault } from "./errors";

const offline = () => new Fault(503, "SCAN_UNAVAILABLE", "Worker Deep Scan tidak dapat dihubungi. Coba lagi atau tambahkan target manual.");
const refusals: Record<number, [number, string, string]> = {
  403: [422, "SCAN_SCOPE", "URL awal ini tidak bisa dipindai. Gunakan halaman HTTPS publik yang bukan aksi seperti logout atau hapus."],
  409: [409, "SCAN_EXPIRED", "Langkah scan ini sudah diproses. Pindai ulang URL yang sama."],
  410: [410, "SCAN_EXPIRED", "Scan kedaluwarsa. Pindai ulang URL yang sama."],
  422: [422, "SCAN_TARGET", "Situs tidak ditemukan atau bukan host publik. Periksa URL awal."],
  429: [429, "SCAN_BUSY", "Worker sedang penuh. Coba lagi beberapa saat."],
};

export async function advanceScan(owner: string, draft: string, startUrl: string, command: ScanCommand): Promise<ScanUpdate> {
  const url = new URL(startUrl).href;
  const config = readDeepScanConfig();
  assert(config && config.secret.length >= 32, 503, "SCAN_UNAVAILABLE", "Worker Deep Scan belum siap.");
  // Ties the job to this owner, draft, revision and address without telling the worker who they are.
  const scope = createHmac("sha256", config.secret)
    .update(JSON.stringify(["bug-hunt-v2", owner, draft, command.revision, url])).digest("hex");
  const response = await postDeepScan(config, { scope, url, command }).catch(() => { throw offline(); });
  if (!response.ok) {
    const refusal = refusals[response.status];
    throw refusal ? new Fault(...refusal) : offline();
  }
  const parsed = scanUpdate.safeParse(await response.json().catch(() => null));
  if (!parsed.success || !consistent(parsed.data, command, new URL(url).origin)) throw offline();
  return parsed.data;
}

function consistent(result: ScanUpdate, command: ScanCommand, origin: string) {
  if (result.scanId !== command.scanId || result.revision !== command.revision ||
      (result.status === "login") !== Boolean(result.publicKey) ||
      (result.status !== "finished" && result.targets.length)) return false;
  const pages = new Map<string, string>();
  for (const item of result.targets) {
    if (item.source !== "scan" || new URL(item.url).origin !== origin || !bugHuntPublicUrl.safeParse(item.url).success) return false;
    if (item.kind === "page" ? item.parentId !== null : !item.parentId || pages.get(item.parentId) !== item.url) return false;
    if (item.kind === "page") pages.set(item.id, item.url);
  }
  return true;
}

/** Adds bookmarklet candidates the worker could not reach, e.g. behind SSO or a bot check. */
export function mergeImported(update: ScanUpdate, imported: BugHuntScan | null): ScanUpdate {
  if (!imported) return update;
  const pages = new Map(update.targets.filter(item => item.kind === "page").map(item => [item.url, item.id]));
  const key = (item: BugHuntTarget, parentId: string | null) => JSON.stringify([item.kind, item.url, parentId, item.label.toLowerCase()]);
  const known = new Set(update.targets.map(item => key(item, item.parentId)));
  const ids = new Map<string, string>();
  const added: BugHuntTarget[] = [];
  for (const item of imported.targets) {
    if (item.kind === "page") {
      const existing = pages.get(item.url);
      ids.set(item.id, existing ?? item.id);
      if (existing) continue;
      pages.set(item.url, item.id);
    }
    const parentId = item.parentId && (ids.get(item.parentId) ?? null);
    if ((item.kind !== "page" && !parentId) || known.has(key(item, parentId))) continue;
    if (update.targets.length + added.length >= 100) break;
    added.push({ ...item, parentId });
  }
  return added.length ? { ...update, targets: [...update.targets, ...added], reasons: [...update.reasons, "imported"] } : update;
}

export async function deepScan(store: BugHuntPersistentStore, ownerId: string, draftId: string, command: ScanCommand): Promise<ScanUpdate> {
  const { revision, scanId } = command;
  const { startUrl } = await store.scanScope(draftId, revision);
  let update: ScanUpdate;
  try {
    update = await advanceScan(ownerId, draftId, startUrl, command);
  } catch (error) {
    if (command.action !== "begin" || !(error instanceof Fault) || error.code !== "SCAN_UNAVAILABLE") throw error;
    // Without a worker the earlier quick scan still gives the user something to start from.
    const quick = await store.scan(ownerId, draftId, revision);
    const visited = quick.targets.length ? 1 : 0;
    const discovered = Math.max(visited, quick.targets.filter(item => item.kind === "page").length);
    return { scanId, revision, status: "finished", targets: quick.targets, reasons: ["fallback"],
      stats: { discovered, visited, skipped: discovered - visited } };
  }
  if (command.action === "cancel") return update;
  try {
    assert((await store.scanScope(draftId, revision)).startUrl === startUrl, 409, "REVISION_CONFLICT", "Draf berubah saat scan berlangsung.");
  } catch (error) {
    await advanceScan(ownerId, draftId, startUrl, { action: "cancel", revision, scanId }).catch(() => {});
    throw error;
  }
  return update.status === "finished" ? mergeImported(update, await store.importedInventory(startUrl, revision)) : update;
}
