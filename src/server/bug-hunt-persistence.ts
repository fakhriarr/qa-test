import "./only";
import { randomUUID } from "node:crypto";
import type { SupabaseClient } from "@supabase/supabase-js";
import { z } from "zod";
import { bugHuntPublicUrl, bugHuntProductionBrief, scanImportSchema, type BugHuntBrief, type BugHuntDraft, type BugHuntScan,
  type BugHuntTarget, type BugHuntProductionRun, type BugHuntDispatchResponse, type BugHuntProductionStart,
  type BugHuntRunSummary, type BugHuntRunSummaryList,
  type BugHuntRunList, type BugHuntAuthorization, type BugHuntCredential } from "../contracts/bug-hunt";
import { createPublicClient } from "./auth";
import { boundedBytes, parse, rawJsonBody, trustedHost } from "./boundary";
import { readBugHuntCredentialConfig, readConfig, readBugHuntWebhookConfig, type AppConfig } from "./config";
import { bugHuntSha, validateBugHuntReportXlsx } from "./bug-hunt-xlsx";
import { bugHuntCallbackToken, bugHuntReportToken, bugHuntStorageCapability, requireBugHuntToken,
  sendBugHuntDispatch, verifyBugHuntCallback } from "./bug-hunt-webhook";
import { databaseFault } from "./database-errors";
import { callDeepScanWorker, discoverSitemapLinks, readPublicHtml, staticHtmlElements, visibleLinkCandidates, type DeepScanResult } from "./discovery";
import { assert, Fault } from "./errors";
import { timedSupabaseFetch } from "./server-timing";

const scopeSchema = z.strictObject({ revision: z.number().int().positive(), origin: z.url(), startUrl: bugHuntPublicUrl });

const messages: Record<string, [number, string]> = {
  NOT_FOUND: [404, "Sumber daya tidak tersedia."],
  REVISION_CONFLICT: [409, "Revisi draf sudah berubah."],
  SCOPE_DENIED: [422, "Gunakan environment standar dan URL HTTPS publik dalam origin yang sama."],
  INVALID_TARGETS: [422, "Target anak harus merujuk ke halaman induk dalam cakupan."],
  EMPTY_SCOPE: [422, "Pilih minimal satu fokus dan satu target."],
};

export function bugHuntPersistenceFault(error: { code?: string; message?: string }) {
  const message = error.message && Object.hasOwn(messages, error.message) ? messages[error.message] : undefined;
  if (message && error.code === `PT${message[0]}`) return new Fault(message[0], error.message!, message[1]);
  return databaseFault(error);
}

// Validates the relayed envelope without opening it: shape comes from the contract, the rest needs only the
// public key id, the snapshot brief and the clock. Errors carry a fixed message and never echo envelope data.
export function assertBugHuntCredential(brief: Pick<BugHuntBrief, "startUrl" | "environmentId">,
  credential: BugHuntCredential, now = Date.now()) {
  const config = readBugHuntCredentialConfig();
  if (!config) throw new Fault(409, "CREDENTIAL_HANDOFF_DISABLED", "Serah kredensial belum aktif di server.");
  if (credential.keyId.toLowerCase() !== config.keyId) {
    throw new Fault(422, "CREDENTIAL_KEY_MISMATCH", "Kunci enkripsi kredensial tidak dikenali server. Muat ulang halaman.");
  }
  const origin = new URL(brief.startUrl).origin;
  if (credential.origin !== origin) {
    throw new Fault(422, "CREDENTIAL_ORIGIN_MISMATCH", "Origin kredensial tidak sama dengan URL awal run ini.");
  }
  if (brief.environmentId === "production") {
    throw new Fault(422, "CREDENTIAL_ENV_NOT_ALLOWED", "Serah kredensial belum diizinkan untuk environment production.");
  }
  const issued = Date.parse(credential.issuedAt);
  if (!Number.isFinite(issued) || now - issued > 60 * 60_000 || issued - now > 5 * 60_000) {
    throw new Fault(422, "CREDENTIAL_EXPIRED", "Envelope kredensial sudah kedaluwarsa. Masukkan login lagi.");
  }
}

const found = <T>(row: T | null): T => {
  assert(row, 404, "NOT_FOUND", "Sumber daya tidak tersedia.");
  return row;
};

export function buildReadOnlyInventory(
  html: string,
  start: URL,
  allowedUrls: string[] | null,
  revision: number,
  extraUrls: string[] = [],
): BugHuntScan {
  const exactUrls = new Set(allowedUrls ?? []);
  const allow = (url: URL) => {
    const source = new URL(url.href);
    source.hash = "";
    return !url.username && !url.password && !url.search && url.origin === start.origin && (!allowedUrls || exactUrls.has(source.href));
  };
  const page: BugHuntTarget = {
    id: randomUUID(), kind: "page", parentId: null, label: start.pathname,
    url: start.href, locator: null, source: "scan", selected: true,
  };
  const targets = [page];
  const seenUrls = new Set<string>([start.href]);
  const anchorIds = new Set<string>();
  const seenPopups = new Set<string>();
  const warnings = ["Inventaris HTML statis (termasuk sitemap same-origin & popup statis). JavaScript dan interaksi klik belum diperiksa."];
  const candidates = [...visibleLinkCandidates(html, start), ...extraUrls];
  for (const candidate of candidates) {
    if (targets.length >= 100) break;
    let url: URL;
    try { url = new URL(candidate); }
    catch { continue; }
    if (!allow(url) || url.href.length > 2048 || seenUrls.has(url.href)) continue;
    const document = new URL(url.href);
    document.hash = "";
    if (url.hash && document.href !== start.href) continue;
    if (url.hash) {
      try { anchorIds.add(decodeURIComponent(url.hash.slice(1))); }
      catch { continue; }
    }
    seenUrls.add(url.href);
    targets.push({ ...page, id: randomUUID(), url: url.href,
      kind: url.hash ? "anchor" : "page", parentId: url.hash ? page.id : null,
      label: (url.hash || url.pathname).slice(0, 200), selected: Boolean(url.hash) });
  }
  for (const { tag, attrs, hidden } of staticHtmlElements(html)) {
    if (targets.length >= 100) break;
    const role = attrs.get("role")?.toLowerCase() ?? "";
    const bsToggle = (attrs.get("data-bs-toggle") ?? attrs.get("data-toggle") ?? "").toLowerCase();
    const isPopupTrigger = !hidden && (
      ((tag === "button" || tag === "a" || role === "button") && attrs.get("aria-haspopup")?.toLowerCase() === "dialog") ||
      attrs.has("popovertarget") ||
      bsToggle === "modal" || bsToggle === "offcanvas" ||
      attrs.has("data-modal-target") || attrs.has("data-dialog-target")
    );
    const isStaticDialog = tag === "dialog" || role === "dialog" || attrs.get("aria-modal")?.toLowerCase() === "true" || attrs.has("popover");
    const popup = isPopupTrigger || isStaticDialog;
    const section = !hidden && /^(section|article|main|aside|header|footer|nav)$/.test(tag);
    if (!popup && !section) continue;
    const id = attrs.get("id");
    if (!popup && id && anchorIds.has(id)) continue;
    const targetRef = attrs.get("popovertarget") || attrs.get("data-bs-target") || attrs.get("data-modal-target") || attrs.get("data-dialog-target") || "";
    const cleanRef = targetRef.replace(/^#/, "");
    const locator = id && /^[A-Za-z_][A-Za-z0-9_-]{0,100}$/.test(id)
      ? "#" + id
      : (isPopupTrigger && cleanRef && /^[A-Za-z_][A-Za-z0-9_-]{0,100}$/.test(cleanRef) ? "#" + cleanRef : null);
    const label = (
      attrs.get("aria-label")?.trim() ||
      attrs.get("title")?.trim() ||
      id ||
      cleanRef ||
      (isStaticDialog ? "Dialog statis" : popup ? "Pemicu dialog" : tag)
    ).slice(0, 200);
    if (popup) {
      const key = locator ? `loc:${locator}` : `lbl:${label.toLowerCase()}`;
      if (seenPopups.has(key)) continue;
      seenPopups.add(key);
    }
    targets.push({ ...page, id: randomUUID(), kind: popup ? "popup_trigger" : "section", label, locator, parentId: page.id });
  }
  return { scanId: randomUUID(), revision, targets, warnings, partial: true };
}

const LOGIN_PATH = /(login|signin|sign-in|masuk|auth|sso)/i;
export const LOGIN_WALL_WARNING = "Halaman mengalihkan ke login; inventaris tidak bisa dibuat tanpa sesi. Tambahkan target manual atau gunakan QA Scan Import dari browser yang sudah login.";
export const CROSS_ORIGIN_REDIRECT_MESSAGE = "Halaman mengalihkan ke origin lain (kemungkinan SSO/login). Tambahkan target manual atau gunakan QA Scan Import dari browser yang sudah login.";
const redirectWarning = (final: URL) => `Halaman awal dialihkan ke ${final.pathname}. Periksa apakah target yang dipilih sudah benar.`;
export const htmlHasPasswordField = (html: string) =>
  [...staticHtmlElements(html)].some(el => el.tag === "input" && el.attrs.get("type")?.toLowerCase() === "password");
// A redirect (final URL differs from the start URL) that lands on a password form or a login-like path.
// Scans never carry cookies or credentials, so such a page is a wall, not an inventory source.
export function isLoginWall(start: URL, final: URL, hasPasswordField: boolean) {
  return final.href !== start.href && (hasPasswordField || LOGIN_PATH.test(final.pathname));
}
export function loginWallInventory(start: URL, revision: number): BugHuntScan {
  return { scanId: randomUUID(), revision, partial: true, warnings: [LOGIN_WALL_WARNING], targets: [{
    id: randomUUID(), kind: "page", parentId: null, label: start.pathname, url: start.href,
    locator: null, source: "scan", selected: true }] };
}

const bucket = "qa-bug-hunt-reports";
const mime = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";
type ArtifactRow = { file_name: "Bug Report.xlsx"; sha256: string; size_bytes: number; ready_at: string | null; object_name: string };
type SnapshotEmbed = { snapshot: BugHuntProductionRun["snapshot"]; sha256: string };
type RunRow = {
  run_id: string; status: BugHuntProductionRun["status"]; delivery_status: BugHuntProductionRun["deliveryStatus"];
  result: BugHuntProductionRun["result"]; last_error: BugHuntProductionRun["error"]; version: number;
  created_at: string; updated_at: string;
  snapshot: SnapshotEmbed | SnapshotEmbed[];
  artifact: ArtifactRow | ArtifactRow[] | null;
};
// PostgREST returns one-to-many arrays when a composite FK (owner_id, run_id) does not
// match the single-column PK (run_id); unwrap both single-object and array embeds safely.
const unwrapRelation = <T>(raw: T | T[] | null | undefined): T | null =>
  Array.isArray(raw) ? (raw[0] ?? null) : (raw ?? null);
const runColumns = "run_id,status,delivery_status,result,last_error,version,created_at,updated_at,snapshot:qa_bug_hunt_snapshots!inner(snapshot,sha256),artifact:qa_bug_hunt_artifacts(file_name,sha256,size_bytes,ready_at,object_name)";
const summaryColumns = "run_id,status,created_at,updated_at,snapshot:qa_bug_hunt_snapshots!inner(start_url:snapshot->brief->>startUrl,environment_id:snapshot->brief->>environmentId,policy_version:snapshot->>policyVersion,targets:snapshot->targets)";
type SummarySnapshot = {
  start_url: string;
  environment_id: BugHuntRunSummary["environmentId"];
  policy_version: BugHuntRunSummary["policyVersion"];
  targets: unknown[] | null;
};
type SummaryRow = Pick<RunRow, "run_id" | "status" | "created_at" | "updated_at"> & {
  snapshot: SummarySnapshot | SummarySnapshot[];
};
type RunPageInput = { limit: number; before?: string; beforeId?: string };

function runSummaryDto(row: SummaryRow): BugHuntRunSummary {
  const snapshot = unwrapRelation(row.snapshot);
  assert(snapshot, 503, "DATABASE_UNAVAILABLE", "Snapshot run tidak ditemukan.");
  return {
    runId: row.run_id, status: row.status, createdAt: row.created_at, updatedAt: row.updated_at,
    startUrl: snapshot.start_url, environmentId: snapshot.environment_id, policyVersion: snapshot.policy_version,
    targetCount: Array.isArray(snapshot.targets) ? snapshot.targets.length : 0,
  };
}
const artifactDto = (a: ArtifactRow) => ({ fileName: a.file_name, sha256: a.sha256, sizeBytes: a.size_bytes, status: "ready" as const });
function runDto(r: RunRow): BugHuntProductionRun {
  const snapshot = unwrapRelation(r.snapshot);
  assert(snapshot, 503, "DATABASE_UNAVAILABLE", "Snapshot run tidak ditemukan.");
  const artifact = unwrapRelation(r.artifact);
  return { runId: r.run_id, status: r.status, deliveryStatus: r.delivery_status, snapshot: snapshot.snapshot,
    snapshotHash: snapshot.sha256, result: r.result, error: r.last_error, version: r.version,
    createdAt: r.created_at, updatedAt: r.updated_at, artifact: artifact?.ready_at ? artifactDto(artifact) : null };
}

export function buildDeepScanInventory(deep: DeepScanResult, start: URL, revision: number): BugHuntScan {
  const finalUrl = new URL(deep.finalUrl);
  const hadQuery = Boolean(finalUrl.search);
  finalUrl.hash = "";
  finalUrl.search = "";
  const page: BugHuntTarget = {
    id: randomUUID(), kind: "page", parentId: null, label: finalUrl.pathname,
    url: finalUrl.href, locator: null, source: "scan", selected: true,
  };
  const targets: BugHuntTarget[] = [page];
  const seenUrls = new Set<string>([finalUrl.href]);
  const anchorIds = new Set<string>();
  const seenPopups = new Set<string>();

  for (const raw of deep.links) {
    if (targets.length >= 100) break;
    let url: URL;
    try { url = new URL(raw); }
    catch { continue; }
    if (url.username || url.password || url.search || url.origin !== start.origin || url.href.length > 2048 || seenUrls.has(url.href)) continue;
    const doc = new URL(url.href);
    doc.hash = "";
    if (url.hash && doc.href !== finalUrl.href) continue;
    if (url.hash) {
      try { anchorIds.add(decodeURIComponent(url.hash.slice(1))); }
      catch { continue; }
    }
    seenUrls.add(url.href);
    targets.push({
      ...page, id: randomUUID(), url: url.href,
      kind: url.hash ? "anchor" : "page", parentId: url.hash ? page.id : null,
      label: (url.hash || url.pathname).slice(0, 200), selected: Boolean(url.hash),
    });
  }

  for (const sec of deep.sections) {
    if (targets.length >= 100) break;
    const locator = typeof sec.locator === "string" && /^#[A-Za-z_][A-Za-z0-9_-]{0,100}$/.test(sec.locator) ? sec.locator : null;
    if (locator && anchorIds.has(locator.slice(1))) continue;
    const label = (sec.label || locator || "section").trim().slice(0, 200);
    if (!label) continue;
    targets.push({ ...page, id: randomUUID(), kind: "section", label, locator, parentId: page.id, selected: true });
  }

  for (const pop of deep.popups) {
    if (targets.length >= 100) break;
    const locator = typeof pop.locator === "string" && pop.locator.trim().length > 0 && pop.locator.trim().length <= 500
      ? pop.locator.trim() : null;
    const label = (pop.label || pop.triggerLabel || "Popup").trim().slice(0, 200);
    if (!label) continue;
    const key = (locator || label).toLowerCase();
    if (seenPopups.has(key)) continue;
    seenPopups.add(key);
    targets.push({ ...page, id: randomUUID(), kind: "popup_trigger", label, locator, parentId: page.id, selected: true });
  }

  const warnings = deep.warnings.length > 0
    ? [...deep.warnings]
    : ["Inventaris Deep Scan (headless Chromium read-only)."];
  if (hadQuery) warnings.push("Query pada URL halaman dibuang karena target tidak boleh memuat query.");
  if (finalUrl.href !== start.href) warnings.push(redirectWarning(finalUrl));
  return { scanId: randomUUID(), revision, targets, warnings, partial: true };
}

export class BugHuntPersistentStore {
  private readonly readScanImport: (startUrl: string) => Promise<DeepScanResult | null>;
  constructor(
    private client: SupabaseClient,
    private readHtml = readPublicHtml,
    private readSitemap: (page: URL) => Promise<string[]> = readHtml === readPublicHtml
      ? discoverSitemapLinks
      : async () => [],
    private runDeepScan: (url: string) => Promise<DeepScanResult | null> = readHtml === readPublicHtml
      ? (u: string) => callDeepScanWorker(u)
      : async () => null,
    readScanImport?: (startUrl: string) => Promise<DeepScanResult | null>,
  ) {
    // Bookmarklet import (real DOM pushed from the laptop browser) takes precedence over
    // server-side fetches only when the production transport is active.
    this.readScanImport = readScanImport
      ?? (readHtml === readPublicHtml ? this.tableScanImport() : async () => null);
  }

  private tableScanImport(): (startUrl: string) => Promise<DeepScanResult | null> {
    return async (url: string) => {
      const { data, error } = await this.client.from("qa_bug_hunt_scan_imports")
        .select("payload,imported_at").eq("start_url", url).maybeSingle();
      if (error) throw bugHuntPersistenceFault(error);
      if (!data) return null;
      const parsed = scanImportSchema.safeParse(data.payload);
      if (!parsed.success) return null;
      const imported = parsed.data;
      return {
        finalUrl: imported.finalUrl, links: imported.links, sections: imported.sections, popups: imported.popups,
        hasPasswordField: imported.pageSummary?.forms.some(form => form.fields.some(field => field.type.toLowerCase() === "password")) ?? false,
        warnings: [`Inventaris dari DOM browser laptop (bookmarklet QA), diimpor ${data.imported_at}.`, ...imported.warnings],
      };
    };
  }

  private async rpc<T>(name: string, args: Record<string, unknown>): Promise<T> {
    const { error, data } = await this.client.rpc(name, args);
    if (error) throw bugHuntPersistenceFault(error);
    assert(data, 503, "DATABASE_UNAVAILABLE", "Layanan data atau migrasi belum siap.");
    return data as T;
  }

  async createDraft(_ownerId: string, brief: BugHuntBrief, targets: BugHuntTarget[]) {
    parse(bugHuntProductionBrief, brief);
    const { draftId, revision } = await this.rpc<BugHuntDraft>("qa_bug_hunt_write_draft",
      { p_id: null, p_revision: null, p_brief: brief, p_targets: targets });
    return { draftId, revision };
  }

  async replaceDraft(_ownerId: string, draftId: string, revision: number, brief: BugHuntBrief, targets: BugHuntTarget[]) {
    parse(bugHuntProductionBrief, brief);
    return this.rpc<BugHuntDraft>("qa_bug_hunt_write_draft",
      { p_id: draftId, p_revision: revision, p_brief: brief, p_targets: targets });
  }

  async getDraft(ownerId: string, draftId: string): Promise<BugHuntDraft> {
    const { error, data } = await this.client.from("qa_bug_hunt_drafts").select("draft_id,revision,brief,targets")
      .eq("owner_id", ownerId).eq("draft_id", draftId).maybeSingle();
    if (error) throw bugHuntPersistenceFault(error);
    const draft = found(data);
    return { draftId: draft.draft_id, revision: draft.revision, brief: draft.brief, targets: draft.targets };
  }

  async scanScope(draftId: string, revision: number) {
    const row = scopeSchema.safeParse(await this.rpc<unknown>("qa_bug_hunt_scan_scope", { p_id: draftId, p_revision: revision }));
    assert(row.success && new URL(row.data.startUrl).origin === row.data.origin,
      422, "SCOPE_DENIED", "Cakupan scan tidak valid.");
    return row.data;
  }

  /** Candidates the user captured with the bookmarklet, when they belong to this start address. */
  async importedInventory(startUrl: string, revision: number): Promise<BugHuntScan | null> {
    const start = new URL(startUrl);
    const imported = await this.readScanImport(start.href).catch(() => null);
    if (!imported) return null;
    const final = new URL(imported.finalUrl);
    if (final.origin !== start.origin || isLoginWall(start, final, imported.hasPasswordField === true)) return null;
    return buildDeepScanInventory(imported, start, revision);
  }

  async scan(_ownerId: string, draftId: string, revision: number): Promise<BugHuntScan> {
    const resolveScope = () => this.scanScope(draftId, revision);
    const scope = await resolveScope(), start = new URL(scope.startUrl);
    let result: BugHuntScan | null = null;
    // A bookmarklet import (real DOM pushed from the laptop browser) wins over server-side
    // fetch and the Deep Scan worker when one exists for this scope.
    const imported = await this.readScanImport(start.href).catch(() => null);
    if (imported) {
      const importedUrl = new URL(imported.finalUrl);
      if (importedUrl.origin === start.origin) {
        result = isLoginWall(start, importedUrl, imported.hasPasswordField === true)
          ? loginWallInventory(start, revision) : buildDeepScanInventory(imported, start, revision);
      }
    }
    if (!result) {
      let fastScan: BugHuntScan | null = null;
      let fastError: unknown = null;
      let loginWall: BugHuntScan | null = null;
      try {
        const { html, url } = await this.readHtml(start.href);
        assert(url.origin === start.origin, 422, "SCAN_UNAVAILABLE", CROSS_ORIGIN_REDIRECT_MESSAGE);
        if (isLoginWall(start, url, htmlHasPasswordField(html))) {
          loginWall = loginWallInventory(start, revision);
        } else {
          const sitemapUrls = await this.readSitemap(url).catch(() => []);
          fastScan = buildReadOnlyInventory(html, url, null, revision, sitemapUrls);
          if (url.href !== start.href) fastScan.warnings.push(redirectWarning(url));
        }
      } catch (error) {
        if (error instanceof Fault && ["DISCOVERY_UNAVAILABLE", "DISCOVERY_TARGET_DENIED"].includes(error.code)) {
          fastError = new Fault(422, "SCAN_UNAVAILABLE", "HTML tidak dapat dibaca. Tambahkan target manual.");
        } else {
          throw error;
        }
      }

      result = loginWall ?? fastScan;
      if (!loginWall && (!result || result.targets.length <= 1)) {
        const deep = await this.runDeepScan(start.href).catch(() => null);
        if (deep) {
          const deepUrl = new URL(deep.finalUrl);
          if (deepUrl.origin === start.origin) {
            result = isLoginWall(start, deepUrl, deep.hasPasswordField === true)
              ? loginWallInventory(start, revision) : buildDeepScanInventory(deep, start, revision);
          }
        }
      }
      if (!result) throw fastError ?? new Fault(422, "SCAN_UNAVAILABLE", "HTML tidak dapat dibaca. Tambahkan target manual.");
    }

    const current = await resolveScope();
    assert(current.revision === scope.revision && current.startUrl === scope.startUrl, 409,
      "REVISION_CONFLICT", "Draf berubah saat scan berlangsung.");
    return result;
  }

  async start(ownerId: string, draftId: string, revision: number, key: string, credential?: BugHuntCredential): Promise<BugHuntProductionStart> {
    // Never lock a new snapshot when dispatch cannot be configured.
    readBugHuntWebhookConfig();
    const started = await this.rpc<BugHuntProductionStart>("qa_bug_hunt_start", { p_id: draftId, p_revision: revision, p_key: key });
    // No new dispatch exists on a replay, so the envelope is ignored rather than sent twice.
    if (started.replay) return { ...started, deliveryStatus: (await this.getRun(ownerId, started.runId)).deliveryStatus };
    const dispatched = await this.dispatch(ownerId, started.runId, "dispatch", credential);
    return { ...started, status: dispatched.status, deliveryStatus: dispatched.deliveryStatus };
  }

  async getRun(ownerId: string, runId: string): Promise<BugHuntProductionRun> {
    const { error, data } = await this.client.from("qa_bug_hunt_runs").select(runColumns)
      .eq("owner_id", ownerId).eq("run_id", runId).maybeSingle<RunRow>();
    if (error) throw bugHuntPersistenceFault(error);
    return runDto(found(data));
  }

  private async runPage<Row extends Pick<RunRow, "created_at" | "run_id">>(ownerId: string, input: RunPageInput, columns: string) {
    let query = this.client.from("qa_bug_hunt_runs").select(columns).eq("owner_id", ownerId);
    if (input.before && input.beforeId) query = query.or(`created_at.lt.${input.before},and(created_at.eq.${input.before},run_id.lt.${input.beforeId})`);
    const { data, error } = await query.order("created_at", { ascending: false }).order("run_id", { ascending: false })
      .limit(input.limit + 1).returns<Row[]>();
    if (error) throw bugHuntPersistenceFault(error);
    const rows = found(data), page = rows.slice(0, input.limit), last = page.at(-1);
    return { page, nextCursor: rows.length > input.limit && last
      ? { before: last.created_at, beforeId: last.run_id } : null };
  }

  async listRuns(ownerId: string, input: RunPageInput): Promise<BugHuntRunList> {
    const { page, nextCursor } = await this.runPage<RunRow>(ownerId, input, runColumns);
    return { runs: page.map(runDto), nextCursor };
  }

  async listRunSummaries(ownerId: string, input: RunPageInput): Promise<BugHuntRunSummaryList> {
    const { page, nextCursor } = await this.runPage<SummaryRow>(ownerId, input, summaryColumns);
    return { runs: page.map(runSummaryDto), nextCursor };
  }

  async dispatch(ownerId: string, runId: string, action: "dispatch" | "retry" | "reconcile" = "dispatch",
    credential?: BugHuntCredential): Promise<BugHuntDispatchResponse> {
    const webhook = readBugHuntWebhookConfig(), config = readConfig(), run = await this.getRun(ownerId, runId);
    // Validate before claim so a bad envelope leaves delivery state untouched.
    if (credential) assertBugHuntCredential(run.snapshot.brief, credential);
    const token = bugHuntCallbackToken(webhook.callbackKeyMaterial, runId, run.snapshot.snapshotId);
    const claim = await this.rpc<{ attemptId: string | null; replay: boolean; status: BugHuntProductionRun["status"];
      deliveryStatus: BugHuntProductionRun["deliveryStatus"]; authorization?: BugHuntAuthorization }>(
      "qa_bug_hunt_claim_dispatch", { p_run_id: runId, p_callback_token_hash: bugHuntSha(token),
        p_storage_cap_hash: bugHuntSha(bugHuntStorageCapability(webhook.callbackKeyMaterial, runId)),
        p_retry: action === "retry", p_reconcile: action === "reconcile" });
    if (claim.replay) return { runId, status: claim.status, deliveryStatus: claim.deliveryStatus, replay: true };
    // Permissions come from the claim (registry re-read inside the run lock), never from the brief.
    const outcome = await sendBugHuntDispatch(config.origin, webhook, run, claim.authorization, fetch, credential);
    return this.rpc<BugHuntDispatchResponse>("qa_bug_hunt_record_webhook_outcome", {
      p_run_id: runId, p_attempt_id: claim.attemptId, p_outcome: outcome.outcome,
      p_error_code: outcome.outcome === "rejected" ? outcome.code : null,
      p_error_message: outcome.outcome === "rejected" ? outcome.message : null,
    });
  }

  async downloadReport(ownerId: string, runId: string, config: AppConfig): Promise<Buffer> {
    const run = await this.getRun(ownerId, runId);
    assert(run.status === "ready" && run.artifact, 409, "ARTIFACT_NOT_READY", "Laporan belum siap.");
    const { data: auth, error } = await this.client.auth.getSession();
    assert(!error && auth.session?.access_token && auth.session.user.id === ownerId, 401, "AUTH_REQUIRED", "Sesi berakhir.");
    const path = `${ownerId}/${runId}/report.xlsx`;
    let response = await timedSupabaseFetch(new URL(`/storage/v1/object/authenticated/${bucket}/${path}`, config.supabaseUrl), {
      headers: { apikey: config.publishableKey, Authorization: `Bearer ${auth.session.access_token}` }, cache: "no-store",
      redirect: "error", signal: AbortSignal.timeout(8000),
    }).catch(() => null);
    if (response && [400, 403, 404].includes(response.status)) {
      await response.body?.cancel().catch(() => {});
      const cap = bugHuntStorageCapability(readBugHuntWebhookConfig().callbackKeyMaterial, runId);
      const fallback = await createPublicClient(config, { "x-qa-storage-capability": cap }).storage.from(bucket).download(path);
      response = fallback.data ? new Response(fallback.data) : null;
    }
    assert(response?.ok, 503, "ARTIFACT_STORAGE_UNAVAILABLE", "Laporan tidak dapat diunduh.");
    const bytes = await boundedBytes(response, 3145728);
    assert(bytes.length === run.artifact.sizeBytes && bugHuntSha(bytes) === run.artifact.sha256,
      503, "ARTIFACT_INTEGRITY_FAILED", "Integritas laporan gagal.");
    return bytes;
  }
}

export async function handleBugHuntMachine(request: Request): Promise<Response> {
  const config = readConfig();
  trustedHost(request, config.origin);
  assert(!request.headers.has("origin") && !request.headers.has("cookie"), 403, "MACHINE_REQUEST_REQUIRED", "Gunakan callback mesin tanpa cookie dan Origin.");
  const path = new URL(request.url);
  assert(!path.search, 400, "INVALID_REQUEST", "Parameter query tidak didukung.");
  if (path.pathname === "/api/v1/callbacks/bug-hunt") {
    assert(request.method === "POST", 405, "METHOD_NOT_ALLOWED", "Gunakan POST.");
    const { rawBytes, json } = await rawJsonBody(request);
    const { event, token } = verifyBugHuntCallback(readBugHuntWebhookConfig(), request, rawBytes, json);
    const applied = await createPublicClient(config).rpc("qa_apply_bug_hunt_callback", { p_callback_token: token, p_event: event });
    if (applied.error) throw bugHuntPersistenceFault(applied.error);
    return Response.json(applied.data, { headers: { "Cache-Control": "no-store" } });
  }
  const match = path.pathname.match(/^\/api\/v1\/callbacks\/bug-hunt\/runs\/([^/]+)\/report$/);
  assert(match, 404, "ROUTE_NOT_FOUND", "Endpoint tidak ditemukan.");
  assert(request.method === "PUT", 405, "METHOD_NOT_ALLOWED", "Gunakan PUT.");
  const runId = parse(z.uuid(), match[1]);
  const webhook = readBugHuntWebhookConfig(), cap = bugHuntStorageCapability(webhook.callbackKeyMaterial, runId);
  const client = createPublicClient(config, { "x-qa-storage-capability": cap });
  const context = await client.rpc("qa_bug_hunt_upload_context", { p_run_id: runId });
  if (context.error) throw bugHuntPersistenceFault(context.error);
  assert(context.data, 404, "NOT_FOUND", "Run tidak tersedia.");
  const token = bugHuntCallbackToken(webhook.callbackKeyMaterial, runId, context.data.snapshotId);
  requireBugHuntToken(request.headers.get("authorization")?.match(/^Bearer ([0-9a-f]{64})$/)?.[1] ?? null, bugHuntReportToken(token, runId));
  assert(["report_pending", "ready"].includes(context.data.status) && Number.isInteger(context.data.verifiedBugCount),
    409, "ARTIFACT_NOT_READY", "Kirim hasil terverifikasi sebelum laporan XLSX.");
  const type = request.headers.get("content-type") ?? "";
  assert(/^multipart\/form-data\s*;/i.test(type), 415, "MULTIPART_REQUIRED", "Gunakan multipart/form-data.");
  const raw = await boundedBytes(request, 3145728 + 65536);
  const form = await new Response(new Uint8Array(raw), { headers: { "Content-Type": type } }).formData()
    .catch(() => { throw new Fault(400, "INVALID_MULTIPART", "Form multipart tidak valid."); });
  const entries = [...form.entries()], file = form.get("file"), sha = form.get("sha256");
  assert(entries.length === 2 && new Set(entries.map(([name]) => name)).size === 2 && file instanceof File &&
    typeof sha === "string" && /^[0-9a-f]{64}$/.test(sha), 400, "INVALID_MULTIPART", "Kirim satu file dan satu sha256.");
  assert(file.name === "Bug Report.xlsx" && file.size > 0, 422, "INVALID_WORKBOOK", "Gunakan Bug Report.xlsx.");
  assert(file.size <= 3145728, 413, "BODY_TOO_LARGE", "File melebihi 3 MiB.");
  const bytes = Buffer.from(await file.arrayBuffer());
  assert(bugHuntSha(bytes) === sha, 422, "HASH_MISMATCH", "SHA-256 file tidak cocok.");
  try { await validateBugHuntReportXlsx(bytes, context.data.verifiedBugCount); }
  catch { throw new Fault(422, "INVALID_WORKBOOK", "XLSX tidak sesuai skema 12 kolom atau verifiedBugCount."); }
  return Response.json(await storeBugHuntReport(client, runId, bytes, sha), { headers: { "Cache-Control": "no-store" } });
}

// Reserve before Storage I/O; after a partial failure only the same immutable bytes may finish this run.
export async function storeBugHuntReport(client: SupabaseClient, runId: string, bytes: Buffer, sha: string) {
  const identity = { p_run_id: runId };
  const reserved = await client.rpc("qa_reserve_bug_hunt_artifact", { ...identity, p_name: "Bug Report.xlsx", p_size: bytes.length, p_sha: sha });
  if (reserved.error) throw bugHuntPersistenceFault(reserved.error);
  const row = reserved.data.artifact as ArtifactRow;
  if (row.ready_at) return { artifact: artifactDto(row), replay: true };
  const storage = client.storage.from(bucket);
  const upload = await storage.upload(row.object_name, new Uint8Array(bytes), { contentType: mime, upsert: false });
  if (upload.error) {
    const existing = await storage.download(row.object_name);
    assert(existing.data && existing.data.size === bytes.length && bugHuntSha(Buffer.from(await existing.data.arrayBuffer())) === sha,
      503, "ARTIFACT_STORAGE_UNAVAILABLE", "Ulangi upload dengan file yang sama, tanpa mengulang hunting.");
  }
  const finished = await client.rpc("qa_finish_bug_hunt_artifact", { ...identity, p_sha: sha });
  if (finished.error) throw bugHuntPersistenceFault(finished.error);
  return { artifact: artifactDto(finished.data.artifact), replay: Boolean(reserved.data.replay || upload.error || finished.data.replay) };
}
