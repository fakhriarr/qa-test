import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import type { Brief, Target } from "../src/components/bug-hunt-client";
import { isReportReady, mergeScanTargets, NO_VERIFIED_BUGS, validHuntUrl } from "../src/components/bug-hunt-scope";
import { createBugHuntFixture, fixtureEnvironment, fixtureUrl } from "./fixtures/bug-hunt-client";

const signal = new AbortController().signal;
const brief: Brief = {
  startUrl: fixtureUrl, environmentId: fixtureEnvironment.environmentId,
  prohibitions: ["Jangan submit formulir"], focus: ["functional"], instructions: "Periksa tampilan popup",
};
const fakeWorkbook = () => Promise.resolve(new Blob(["unit test bytes"]));

test("validasi form menolak HTTP, kredensial URL, URL panjang, dan origin fixture lain", async () => {
  assert.equal(validHuntUrl(fixtureUrl), true);
  for (const url of ["http://bug-hunt.test/", "https://user@bug-hunt.test/", fixtureUrl + "x".repeat(2048), "aplikasi"]) {
    assert.equal(validHuntUrl(url), false);
  }
  const client = createBugHuntFixture("partial", fakeWorkbook);
  const draft = await client.createDraft({ brief, targets: [] }, signal);
  await assert.rejects(client.saveDraft(draft.draftId, { revision: draft.revision, brief: { ...brief, startUrl: "https://other.invalid/" }, targets: [] }, signal), /Fixture hanya/);
});

test("scan parsial menjaga hierarki, pilihan lama, target manual dan batas jumlah", async () => {
  const client = createBugHuntFixture("partial", fakeWorkbook);
  const draft = await client.createDraft({ brief, targets: [] }, signal);
  const saved = await client.saveDraft(draft.draftId, { revision: draft.revision, brief, targets: [] }, signal);
  const scan = await client.scan(draft.draftId, saved.revision, signal);
  assert.equal(scan.partial, true);
  const [page, anchor, section, popup] = scan.targets;
  assert.deepEqual(scan.targets.map(target => target.kind), ["page", "anchor", "section", "popup_trigger"]);
  assert.ok([anchor, section, popup].every(target => target.parentId === page.id));
  const manual = { ...popup, id: crypto.randomUUID(), source: "manual", label: "Popup manual" } as const;
  const second = await client.scan(draft.draftId, scan.revision, signal);
  const merged = mergeScanTargets([page, { ...anchor, selected: false }, manual], second.targets);
  assert.equal(merged.targets.find(target => target.id === anchor.id)?.selected, false);
  assert.equal(merged.targets.find(target => target.id === second.targets[2].id)?.parentId, page.id);
  assert.ok(merged.targets.some(target => target.id === manual.id));
  assert.ok(mergeScanTargets([page, manual], []).targets.some(target => target.id === page.id));
  const full = Array.from({ length: 99 }, (_, index): Target => ({ ...page, id: `manual-${index}`, source: "manual" }));
  const capped = mergeScanTargets(full, scan.targets);
  assert.equal(capped.targets.length, 100);
  assert.equal(capped.omitted, true);
  await client.saveDraft(draft.draftId, { revision: scan.revision, brief, targets: scan.targets }, signal);
  await assert.rejects(client.scan(draft.draftId, saved.revision, signal), /Revisi/);
});

test("scan gagal tetap bisa mulai dari target manual dan replay mempertahankan snapshot", async () => {
  const client = createBugHuntFixture("scan-error", fakeWorkbook);
  const draft = await client.createDraft({ brief, targets: [] }, signal);
  const saved = await client.saveDraft(draft.draftId, { revision: draft.revision, brief, targets: [] }, signal);
  await assert.rejects(client.scan(draft.draftId, saved.revision, signal), /tidak dapat dibaca/);
  const key = crypto.randomUUID();
  await assert.rejects(client.startRun(draft.draftId, saved.revision, key, signal), /Pilih target dan fokus/);
  const manual: Target = { id: crypto.randomUUID(), kind: "page", source: "manual", label: "Target manual", url: fixtureUrl, parentId: null, locator: null, selected: true };
  const edited = await client.saveDraft(draft.draftId, { revision: saved.revision, brief, targets: [manual] }, signal);
  const started = await client.startRun(draft.draftId, edited.revision, key, signal);
  const after = await client.saveDraft(draft.draftId, { revision: edited.revision, brief: { ...brief, instructions: "Perubahan draf" }, targets: [] }, signal);
  const replay = await client.startRun(draft.draftId, edited.revision, key, signal);
  assert.deepEqual(replay, { ...started, replay: true });
  await assert.rejects(client.startRun(draft.draftId, after.revision, key, signal), /Kunci sudah dipakai/);
  const run = await client.getRun(started.runId, signal);
  assert.equal(run.status, "handoff_pending");
  assert.equal(run.snapshot.instructions, brief.instructions);
  assert.deepEqual(run.snapshot.targets, [manual]);
  assert.equal(isReportReady(run), false);
});

test("status, alasan, konfirmasi, saran, kegagalan upload dan hasil nol tetap terpisah", async () => {
  for (const scenario of ["partial", "zero"] as const) {
    let workbookCalls = 0;
    const client = createBugHuntFixture(scenario, () => {
      workbookCalls++;
      return fakeWorkbook();
    });
    const draft = await client.createDraft({ brief, targets: [] }, signal);
    const saved = await client.saveDraft(draft.draftId, { revision: draft.revision, brief, targets: [] }, signal);
    const scan = await client.scan(draft.draftId, saved.revision, signal);
    const selection = await client.saveDraft(draft.draftId, { revision: scan.revision, brief, targets: scan.targets }, signal);
    const { runId } = await client.startRun(draft.draftId, selection.revision, crypto.randomUUID(), signal);
    await assert.rejects(client.download(runId, signal), /belum siap/);
    const steps = [];
    for (let index = 0; index < 6; index++) steps.push(await client.getRun(runId, signal));
    assert.deepEqual(steps.map(run => run.status), ["handoff_pending", "dispatched", "inspecting", "result_received", "report_pending", "ready"]);
    assert.deepEqual(steps.map(isReportReady), [false, false, false, false, false, true]);
    const [, , , received, pending, ready] = steps;
    assert.deepEqual(ready.result, received.result);
    assert.deepEqual(ready.snapshot, pending.snapshot);
    assert.equal(workbookCalls, 1);
    assert.equal((await client.getRun(runId, signal)).artifact?.sha256, ready.artifact?.sha256);
    if (scenario === "partial") {
      assert.equal(pending.error?.code, "REPORT_UPLOAD_UNAVAILABLE");
      assert.ok(received.result?.targets.find(target => target.status === "blocked")?.reason);
      assert.ok(received.result?.targets.find(target => target.status === "skipped")?.reason);
      assert.equal(received.result?.needsConfirmation.length, 1);
      assert.ok(received.result?.nextRunSuggestions.every(suggestion => !ready.snapshot.targets.some(target => target.url === suggestion.url)));
    } else {
      assert.equal(pending.error, null);
      assert.equal(ready.result?.verifiedBugs.length, 0);
      assert.equal(NO_VERIFIED_BUGS, "Tidak ada bug terverifikasi pada cakupan yang diperiksa.");
    }
  }
});

test("sumber navigasi mempertahankan urutan dan status aktif, dengan fixture khusus development", () => {
  const source = (file: string) => readFileSync(new URL(file, import.meta.url), "utf8");
  const shell = source("../src/components/dashboard-shell.tsx");
  const paths = ["/permintaan/baru", "/permintaan/review", "/testing", "/bug-hunt"];
  const linkPositions = paths.map(path => shell.indexOf(`href="${path}"`));
  assert.ok(linkPositions.every((index, i) => index >= 0 && (i === 0 || index > linkPositions[i - 1])));
  for (const key of ["overview", "generate", "review", "automation", "bug-hunt"]) {
    assert.ok(shell.includes(`aria-current={active === "${key}" ? "page" : undefined}`));
  }
  assert.match(source("../src/app/bug-hunt/fixture/page.tsx"), /process\.env\.NODE_ENV !== "development"\) notFound\(\)/);
  assert.match(source("../src/app/bug-hunt/page.tsx"), /process\.env\.NODE_ENV === "development" && process\.env\.QA_BUG_HUNT_FIXTURE === "1"/);
});
