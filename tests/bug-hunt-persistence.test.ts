import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import type { SupabaseClient } from "@supabase/supabase-js";
import { BugHuntPersistentStore } from "../src/server/bug-hunt-persistence";
import { Fault } from "../src/server/errors";

const origin = "https://approved.example.com";
const startUrl = origin + "/";
const approval = { origin, startUrl, revision: 2 };
const draftId = randomUUID();
const owner = randomUUID();
const html = `<header aria-label="Hero"><a href="#intro">Intro</a></header>
  <section id="intro"><button aria-haspopup="dialog" id="contact">Contact</button></section>
  <section hidden id="hidden">Hidden</section>
  <a href="/help">Help</a><a href="/out">Out</a>
  <a href="https://another.example.com/">External</a>
  <script>const text = '<button aria-haspopup="dialog" id="fake">Fake</button>';</script>`;

function storeWith(scopes: unknown[], readError?: Fault) {
  const calls: string[] = [];
  let scopeIndex = 0;
  const rpc = async (name: string, args: unknown) => {
    assert.equal(name, "qa_bug_hunt_scan_scope");
    assert.deepEqual(args, { p_id: draftId, p_revision: 2 });
    const data = scopes[scopeIndex++];
    if (data instanceof Error) return { error: { code: "PT422", message: data.message } };
    return { data };
  };
  const store = new BugHuntPersistentStore({ rpc } as unknown as SupabaseClient, async target => {
    calls.push(target);
    if (readError) throw readError;
    return { url: new URL(target), html };
  });
  return { store, calls };
}

test("open scan reads only start document and inventories same-origin static markup", async () => {
  const { store, calls } = storeWith([approval, approval]);
  const scan = await store.scan(owner, draftId, 2);
  assert.deepEqual(calls, [startUrl]);
  assert.equal(scan.revision, 2);
  assert.equal(scan.partial, true);
  assert.deepEqual(scan.targets.map(t => [t.kind, t.label]), [
    ["page", "/"], ["anchor", "#intro"], ["page", "/help"], ["page", "/out"],
    ["section", "Hero"], ["popup_trigger", "contact"],
  ]);
  assert.equal(scan.targets[2].selected, false);
  assert.equal(scan.targets[5].locator, "#contact");
  assert.ok(scan.targets.filter(t => t.parentId).every(t => t.parentId === scan.targets[0].id));
});

test("open scan fails closed and discards results when draft changes mid-scan", async () => {
  for (const scope of [new Error("SCOPE_DENIED"), {}, { ...approval, startUrl: "https://127.0.0.1/" },
    { ...approval, startUrl: origin + "/?token=fixture" }]) {
    const { store, calls } = storeWith([scope]);
    await assert.rejects(store.scan(owner, draftId, 2), { code: "SCOPE_DENIED" });
    assert.deepEqual(calls, []);
  }
  const unavailable = storeWith([approval], new Fault(422, "DISCOVERY_UNAVAILABLE", "Fixture unavailable"));
  await assert.rejects(unavailable.store.scan(owner, draftId, 2), { code: "SCAN_UNAVAILABLE" });
  assert.deepEqual(unavailable.calls, [startUrl]);
  const changed = storeWith([approval, { ...approval, revision: approval.revision + 1 }]);
  await assert.rejects(changed.store.scan(owner, draftId, 2), { code: "REVISION_CONFLICT" });
  assert.deepEqual(changed.calls, [startUrl]);
  const revoked = storeWith([approval, new Error("SCOPE_DENIED")]);
  await assert.rejects(revoked.store.scan(owner, draftId, 2), { code: "SCOPE_DENIED" });
  assert.deepEqual(revoked.calls, [startUrl]);
});

test("getRun, listRuns, and downloadReport unwrap PostgREST array embeds for qa_bug_hunt_artifacts", async t => {
  const runIdReady = randomUUID();
  const runIdEmpty = randomUUID();
  const reportBytes = Buffer.from("PK\x03\x04bug-hunt-report-xlsx-fixture", "utf8");
  const reportSha = createHash("sha256").update(reportBytes).digest("hex");
  const snapshotPayload = {
    brief: { environmentId: "staging", startUrl, prohibitions: [], instructions: "", focus: ["functional"] },
    targets: [{ id: randomUUID(), kind: "page", parentId: null, label: "/", url: startUrl, locator: null, source: "scan", selected: true }],
  };
  const makeRow = (runId: string, artifact: unknown) => ({
    run_id: runId,
    status: "ready",
    delivery_status: "accepted",
    result: { targets: [], needsConfirmation: [], nextRunSuggestions: [], verifiedBugCount: 0 },
    last_error: null,
    version: 3,
    created_at: "2026-12-09T04:45:23.000Z",
    updated_at: "2026-12-09T04:54:23.000Z",
    snapshot: { snapshot: snapshotPayload, sha256: "a".repeat(64) },
    artifact,
  });
  const readyArtifactRow = {
    file_name: "Bug Report.xlsx",
    sha256: reportSha,
    size_bytes: reportBytes.length,
    ready_at: "2026-12-09T04:54:23.972804+00:00",
    object_name: `${owner}/${runIdReady}/report.xlsx`,
  };
  const rowsById = new Map<string, ReturnType<typeof makeRow>>([
    [runIdReady, makeRow(runIdReady, [readyArtifactRow])],
    [runIdEmpty, makeRow(runIdEmpty, [])],
  ]);

  const fakeClient = {
    from: (table: string) => {
      assert.equal(table, "qa_bug_hunt_runs");
      return {
        select: () => {
          let selectedRunId: string | null = null;
          const chain = {
            eq: (col: string, val: string) => {
              if (col === "run_id") selectedRunId = val;
              return chain;
            },
            order: () => chain,
            or: () => chain,
            limit: () => chain,
            returns: async () => ({
              data: [rowsById.get(runIdReady), rowsById.get(runIdEmpty)],
              error: null,
            }),
            maybeSingle: async () => ({
              data: selectedRunId ? (rowsById.get(selectedRunId) ?? null) : null,
              error: null,
            }),
          };
          return chain;
        },
      };
    },
    auth: {
      getSession: async () => ({
        data: { session: { access_token: "test-jwt", user: { id: owner } } },
        error: null,
      }),
    },
  } as unknown as SupabaseClient;

  const store = new BugHuntPersistentStore(fakeClient);

  // getRun: array with ready_at -> artifact DTO; empty array -> null.
  const readyRun = await store.getRun(owner, runIdReady);
  assert.deepEqual(readyRun.artifact, {
    fileName: "Bug Report.xlsx",
    sha256: reportSha,
    sizeBytes: reportBytes.length,
    status: "ready",
  });
  const emptyRun = await store.getRun(owner, runIdEmpty);
  assert.equal(emptyRun.artifact, null);

  // listRuns: preserves ready artifact DTO from array embed and null for empty array.
  const listed = await store.listRuns(owner, { limit: 20 });
  assert.equal(listed.runs.length, 2);
  assert.equal(listed.runs[0].artifact?.status, "ready");
  assert.equal(listed.runs[0].artifact?.fileName, "Bug Report.xlsx");
  assert.equal(listed.runs[1].artifact, null);

  // downloadReport: succeeds when artifact arrives as [ArtifactRow], throws 409 when [].
  const originalFetch = globalThis.fetch;
  t.after(() => { globalThis.fetch = originalFetch; });
  globalThis.fetch = (async () => new Response(new Uint8Array(reportBytes), { status: 200 })) as typeof fetch;

  const config = { origin: "https://qai.example.invalid", supabaseUrl: "https://sb.example.invalid", publishableKey: "pk_test" };
  const downloaded = await store.downloadReport(owner, runIdReady, config);
  assert.deepEqual(downloaded, reportBytes);
  await assert.rejects(store.downloadReport(owner, runIdEmpty, config), { status: 409, code: "ARTIFACT_NOT_READY" });
});

test("migration 020 aligns qa-bug-hunt-reports Storage policies with Smart CDN info/head prechecks", () => {
  const sql = readFileSync("supabase/migrations/020_bug_hunt_storage_download_info.sql", "utf8");
  for (const op of [
    "object.get_authenticated",
    "object.get_authenticated_info",
    "object.head_authenticated_info",
    "object.info_authenticated",
  ]) {
    assert.ok(sql.includes(`'${op}'`), `expected migration 020 to allow ${op}`);
  }
  assert.ok(sql.includes("CREATE OR REPLACE FUNCTION public.qa_bug_hunt_storage_allowed"));
  assert.ok(sql.includes("ALTER POLICY qa_bug_hunt_storage_select_fence ON storage.objects"));
});
