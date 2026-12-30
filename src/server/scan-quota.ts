import "./only";
import { Fault } from "./errors";

// Shared in-process quota, best effort: the dashboard runs as one instance today, so a restart or a
// second instance forgets these entries and the worker's own session limit still applies. Entries
// live in memory only, never in a row or a log. Used by Bug Hunt and Generate Test Case scans alike.
const activeScans = new Map<string, Map<string, number>>();
const scanQuota = { max: 2, ttl: 11 * 60_000 };

export function claimScan(ownerId: string, scanId: string) {
  const now = Date.now(), sessions = activeScans.get(ownerId) ?? new Map<string, number>();
  for (const [id, expires] of sessions) if (expires <= now) sessions.delete(id);
  if (!sessions.has(scanId) && sessions.size >= scanQuota.max) {
    throw new Fault(429, "SCAN_BUSY", "Terlalu banyak scan aktif. Tunggu salah satu selesai.");
  }
  sessions.set(scanId, now + scanQuota.ttl);
  activeScans.set(ownerId, sessions);
}

export function touchScan(ownerId: string, scanId: string) {
  const sessions = activeScans.get(ownerId);
  if (sessions?.has(scanId)) sessions.set(scanId, Date.now() + scanQuota.ttl);
}

export function releaseScan(ownerId: string, scanId: string) {
  const sessions = activeScans.get(ownerId);
  if (!sessions) return;
  sessions.delete(scanId);
  if (!sessions.size) activeScans.delete(ownerId);
}
