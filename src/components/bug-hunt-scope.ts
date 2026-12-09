import type { HuntRun, RunStatus, Target } from "@/components/bug-hunt-client";
import { BUG_HUNT_ZERO_MESSAGE } from "@/contracts/bug-hunt";
import type { DispatchAction } from "@/components/bug-hunt-client";
import type { Tone } from "@/components/ui";

export const historyStatusLabel: Record<RunStatus, string> = {
  handoff_pending: "Menunggu pengiriman",
  scope_locked: "Cakupan terkunci",
  dispatched: "Terkirim",
  inspecting: "Pemeriksaan berjalan",
  running: "Pemeriksaan berjalan",
  failed: "Gagal",
  result_received: "Hasil diterima",
  report_pending: "Menunggu laporan XLSX",
  ready: "Laporan siap",
};

export const historyStatusTone: Record<RunStatus, Tone> = {
  handoff_pending: "neutral",
  scope_locked: "neutral",
  dispatched: "info",
  inspecting: "active",
  running: "active",
  failed: "problem",
  result_received: "info",
  report_pending: "active",
  ready: "done",
};

export function dispatchAction(run: HuntRun | null): DispatchAction | null {
  if (!run || !["scope_locked", "dispatched"].includes(run.status)) return null;
  if (run.deliveryStatus === "not_sent") return "dispatch";
  if (run.deliveryStatus === "failed") return "retry";
  if (["sending", "unknown", "accepted"].includes(run.deliveryStatus ?? "")) return "reconcile";
  return null;
}

export function verifiedBugCount(run: HuntRun) {
  const result = run.result;
  return result && "verifiedBugCount" in result ? result.verifiedBugCount : result?.verifiedBugs.length ?? 0;
}

export const MAX_TARGETS = 100;
export const NO_VERIFIED_BUGS = BUG_HUNT_ZERO_MESSAGE;

export function isReportReady(run: HuntRun | null): run is HuntRun & { artifact: NonNullable<HuntRun["artifact"]> } {
  return run?.status === "ready" && run.artifact?.status === "ready";
}

export function httpsUrl(value: string) {
  try {
    const url = new URL(value);
    if (url.protocol === "https:" && !url.username && !url.password) return url;
  } catch {
    return null;
  }
  return null;
}

export function validHuntUrl(value: string) {
  return value.length <= 2048 && httpsUrl(value) !== null;
}

export function mergeScanTargets(existing: Target[], scanned: Target[]) {
  function keys(items: Target[]) {
    const ownKey = (item: Target) => JSON.stringify([item.kind, item.url, item.label, item.locator]);
    const parents = new Map(items.filter(item => item.kind === "page").map(item => [item.id, ownKey(item)]));
    return (item: Target) => JSON.stringify([item.parentId && parents.get(item.parentId), ownKey(item)]);
  }

  const existingKey = keys(existing);
  const scannedKey = keys(scanned);
  const old = new Map(existing.filter(item => item.source === "scan").map(item => [existingKey(item), item]));
  const idMap = new Map<string, string>();
  const candidates = scanned.filter(item => item.source === "scan").map(item => {
    const previous = old.get(scannedKey(item));
    const id = previous?.id ?? item.id;
    idMap.set(item.id, id);
    return { ...item, id, selected: previous?.selected ?? item.selected };
  });
  const targets = existing.filter(item => item.source === "manual");
  // Keep the scanned parent of any manual child when a later scan misses that page.
  const manualParents = new Set(targets.map(item => item.parentId));
  const candidateIds = new Set(candidates.map(item => item.id));
  for (const previous of existing) {
    if (previous.kind === "page" && previous.source === "scan" && manualParents.has(previous.id) && !candidateIds.has(previous.id)) {
      targets.push(previous);
    }
  }
  targets.push(...candidates.filter(item => item.kind === "page").slice(0, MAX_TARGETS - targets.length));
  const parentIds = new Set(targets.filter(item => item.kind === "page").map(item => item.id));
  const children = candidates.flatMap(item => {
    const parentId = item.parentId && idMap.get(item.parentId);
    return parentId && parentIds.has(parentId) ? [{ ...item, parentId }] : [];
  });
  targets.push(...children.slice(0, MAX_TARGETS - targets.length));
  const selectedParents = new Set(targets.filter(item => item.selected).map(item => item.parentId));
  return {
    targets: targets.map(item => selectedParents.has(item.id) ? { ...item, selected: true } : item),
    omitted: candidates.length > targets.filter(item => candidateIds.has(item.id)).length,
  };
}
