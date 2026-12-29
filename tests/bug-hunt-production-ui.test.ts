import assert from "node:assert/strict";
import { test } from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { bugHuntClient, type HuntRun } from "../src/components/bug-hunt-client";
import BugHuntRun from "../src/components/bug-hunt-run";
import BugHuntWorkspace from "../src/components/bug-hunt-workspace";
import { dispatchAction, isReportReady } from "../src/components/bug-hunt-scope";
import { BUG_HUNT_ZERO_MESSAGE, type BugHuntProductionRun } from "../src/contracts/bug-hunt";

const signal = new AbortController().signal;
const productionRun: BugHuntProductionRun = {
  runId: crypto.randomUUID(), status: "report_pending", deliveryStatus: "accepted", version: 3,
  createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(), snapshotHash: "a".repeat(64),
  snapshot: { snapshotId: crypto.randomUUID(), draftId: crypto.randomUUID(), createdAt: new Date().toISOString(),
    revision: 1, policyVersion: "open-readonly-v1", targets: [], brief: {
      startUrl: "https://example.com/", environmentId: "production", focus: ["functional"], instructions: "", prohibitions: [],
    } },
  artifact: null, error: null,
  result: { targets: [], needsConfirmation: [], nextRunSuggestions: [], verifiedBugs: [], verifiedBugCount: 7, summaryMessage: null },
};
const display = (raw = productionRun): HuntRun => ({ ...raw, snapshot: { ...raw.snapshot.brief, targets: raw.snapshot.targets } });
function html(run: HuntRun) {
  return renderToStaticMarkup(createElement(BugHuntRun, { run, snapshot: run.snapshot, environmentName: "Production",
    refresh() {}, refreshing: false, download() {}, downloading: false, dispatch() {} }));
}

test("Production client preserves start key, flattens get/list snapshots and sends explicit dispatch commands", async () => {
  const original = globalThis.fetch;
  const requests: Array<{ url: string; init?: RequestInit }> = [];
  globalThis.fetch = async (input, init) => {
    const url = String(input); requests.push({ url, init });
    const body = url.includes("?limit") ? { runs: [productionRun], nextCursor: null }
      : init?.method === "POST" ? { runId: productionRun.runId, status: "dispatched", replay: true } : productionRun;
    return Response.json(body);
  };
  try {
    const key = crypto.randomUUID();
    await bugHuntClient.startRun("draft", 4, key, signal);
    await bugHuntClient.startRun("draft", 4, key, signal);
    assert.deepEqual(requests[0], requests[1]);
    assert.equal(new Headers(requests[0].init?.headers).get("Idempotency-Key"), key);
    assert.equal((await bugHuntClient.getRun(productionRun.runId, signal)).snapshot.startUrl, "https://example.com/");
    const cursor = { before: productionRun.createdAt, beforeId: productionRun.runId };
    assert.equal((await bugHuntClient.listRuns!(cursor, signal)).runs[0].deliveryStatus, "accepted");
    const query = new URL(requests.at(-1)!.url, "http://localhost").searchParams;
    assert.equal(query.get("beforeId"), cursor.beforeId);
    for (const action of ["dispatch", "retry", "reconcile"] as const) {
      await bugHuntClient.dispatch!(productionRun.runId, action, signal);
      const request = requests.at(-1)!;
      assert.ok(request.url.endsWith(`/${action}`));
      assert.equal(request.init?.method, "POST");
      assert.equal(request.init?.body, "{}");
    }
  } finally { globalThis.fetch = original; }
});

test("Production pending results cannot claim success or download; count comes from verifiedBugCount", () => {
  const pending = display();
  assert.equal(isReportReady(pending), false);
  assert.doesNotMatch(html(pending), /Unduh XLSX|7 bug terverifikasi|Tidak ada bug terverifikasi/);
  assert.match(html(pending), /12 kolom resmi/);
  const ready: HuntRun = { ...pending, status: "ready", artifact: { status: "ready", fileName: "Bug Report.xlsx", sha256: "b".repeat(64), sizeBytes: 123 } };
  assert.match(html(ready), /7 bug terverifikasi/);
  assert.match(html(ready), /Unduh XLSX/);
  const zero = { ...ready, result: { ...productionRun.result!, verifiedBugCount: 0 } };
  assert.ok(html(zero).includes(BUG_HUNT_ZERO_MESSAGE));
  assert.match(html(zero), /Unduh XLSX/);
  assert.equal(isReportReady({ ...ready, artifact: null }), false);
});

test("delivery recovery never redispatches running, failed, ready or report upload pending runs", () => {
  for (const status of ["running", "failed", "ready", "report_pending"] as const) {
    for (const deliveryStatus of ["not_sent", "sending", "accepted", "failed", "unknown"] as const) {
      assert.equal(dispatchAction({ ...display(), status, deliveryStatus }), null);
    }
  }
  for (const [deliveryStatus, action] of [["not_sent", "dispatch"], ["failed", "retry"], ["unknown", "reconcile"], ["sending", "reconcile"], ["accepted", "reconcile"]] as const) {
    assert.equal(dispatchAction({ ...display(), status: "scope_locked", deliveryStatus }), action);
  }
});

test("BugHuntWorkspace renders a 4-step wizard with a history button in the page header", () => {
  const markup = renderToStaticMarkup(createElement(BugHuntWorkspace, {
    client: bugHuntClient,
    environments: [{ environmentId: "staging", name: "Staging" }],
  }));
  assert.doesNotMatch(markup, /aria-label="Mode Bug Hunt"/);
  assert.match(markup, /<div class="page-header-actions">(?:<style.*?<\/style>)?<button[^>]*class="ui-buttonc"[^>]*data-variant="primary"[^>]*>.*?<span[^>]*>Riwayat Hunting<\/span><\/button>/s);
  assert.match(markup, /Brief &amp; Target Awal/);
  assert.match(markup, /Target Pemeriksaan/);
  assert.match(markup, /Fokus &amp; Batasan/);
  assert.match(markup, /Tinjau &amp; Mulai/);
  assert.match(markup, /aria-current="step"/);
  assert.match(markup, /Langkah 1 dari 4/);
  assert.match(markup, />Lanjut</);
  assert.doesNotMatch(markup, />Mulai Hunting</);
});
