import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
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
