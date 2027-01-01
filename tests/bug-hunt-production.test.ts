import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import ExcelJS from "exceljs";
import JSZip from "jszip";
import type { SupabaseClient } from "@supabase/supabase-js";
import { BUG_HUNT_COLUMNS, BUG_HUNT_ENVIRONMENTS, BUG_HUNT_ZERO_MESSAGE, bugHuntCallback,
  bugHuntProductionBrief, bugHuntListRunsQuery, type BugHuntProductionRun } from "../src/contracts/bug-hunt";
import { validateBugHuntReportXlsx, bugHuntSha } from "../src/server/bug-hunt-xlsx";
import { checkXlsxArchive } from "../src/server/testing-xlsx";
import { readBugHuntWebhookConfig } from "../src/server/config";
import { buildBugHuntDispatch, bugHuntCallbackToken, bugHuntReportToken, bugHuntStorageCapability,
  verifyBugHuntCallback, sendBugHuntDispatch } from "../src/server/bug-hunt-webhook";
import { storeBugHuntReport } from "../src/server/bug-hunt-persistence";
import { signCallbackPayload, signOpenBotWebhook } from "../src/server/webhook";
import { handleBugHunt, handleBugHuntCallback } from "../src/server/bug-hunt-api";

const official = "/data/OpenBot/Shared/Transfers/ac3c6552-0e19-496e-a9d7-eda46573f330/Bug Report.xlsx";
async function report(count = 0, modify?: (sheet: ExcelJS.Worksheet) => void) {
  const workbook = new ExcelJS.Workbook(), sheet = workbook.addWorksheet("Staging");
  sheet.addRow([...BUG_HUNT_COLUMNS]);
  for (let i = 0; i < count; i++) sheet.addRow(["Home", "1. Read label", "Wrong label", "Correct label", "", "", "High", "Open", "", "New", "Analyst", ""]);
  modify?.(sheet);
  return Buffer.from(await workbook.xlsx.writeBuffer());
}
const opts = { allowWorksheetExternalHyperlinks: true };
async function alter(bytes: Buffer, path: string, value: string) {
  const zip = await JSZip.loadAsync(bytes); zip.file(path, value);
  return zip.generateAsync({ type: "nodebuffer", compression: "DEFLATE" });
}

test("Production reports validate 12 canonical columns, enums, banners, exact count and zero bugs", async () => {
  assert.equal(BUG_HUNT_COLUMNS.length, 12);
  assert.deepEqual(await validateBugHuntReportXlsx(await report(), 0), { verifiedBugCount: 0 });
  await validateBugHuntReportXlsx(await report(1, s => { s.mergeCells("A3:L3"); s.getCell("A3").value = new Date(); }), 1);
  for (const [bytes, count] of [
    [await report(), 1], [await report(1), 0], [await report(1, s => { s.getCell("G2").value = "Critical"; }), 1],
    [await report(1, s => { s.getCell("H2").value = "Closed"; }), 1],
    [await report(1, s => { s.getCell("J2").value = "Pass"; }), 1],
    [await report(1, s => { s.getCell("K2").value = ""; }), 1],
    [await report(0, s => { s.getCell("A2").value = BUG_HUNT_ZERO_MESSAGE; }), 0],
    [await report(0, s => { s.getCell("A1").value = 0; }), 0],
    [await report(0, s => { s.getCell("M1").value = "unexpected"; }), 0],
  ] as const) await assert.rejects(validateBugHuntReportXlsx(bytes, count));
  await validateBugHuntReportXlsx(await report(1, s => { s.getCell("F2").value = { text: "Evidence", hyperlink: "https://jam.dev/c/report" }; }), 1);
});

test("external hyperlink opt-in permits only worksheet HTTP(S) links without userinfo", async () => {
  const bytes = await report(1, s => { s.getCell("F2").value = { text: "Evidence", hyperlink: "https://jam.dev/c/report" }; });
  assert.throws(() => checkXlsxArchive(bytes));
  checkXlsxArchive(bytes, undefined, opts);
  const rel = (target: string, type = "hyperlink", mode = "External") => `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/${type}" Target="${target}" TargetMode="${mode}"/></Relationships>`;
  for (const [path, xml] of [
    ["_rels/.rels", rel("https://example.com/")], ["xl/_rels/workbook.xml.rels", rel("https://example.com/")],
    ["xl/worksheets/_rels/sheet1.xml.rels", rel("file:///etc/passwd")],
    ["xl/worksheets/_rels/sheet1.xml.rels", rel("https://user:pass@example.com/")],
    ["xl/worksheets/_rels/sheet1.xml.rels", rel("https://example.com/", "oleObject")],
    ["xl/worksheets/_rels/sheet1.xml.rels", rel("javascript:alert(1)", "hyperlink", "&#69;xternal")],
    ["xl/worksheets/sheet1.xml", '<!DOCTYPE x [<!ENTITY x SYSTEM "file:///etc/passwd">]><x/>'],
    ["xl/worksheets/sheet1.xml", '<worksheet><c><f>1+1</f></c></worksheet>'],
    ["xl/worksheets/sheet1.xml", '<worksheet><dataValidation><formula1>WEBSERVICE("https://example.com/")</formula1></dataValidation></worksheet>'],
    ["xl/workbook.xml", '<workbook><definedNames><definedName name="unsafe">1+1</definedName></definedNames></workbook>'],
    ["_rels/.rels", rel("https://example.com/", "hyperlink", "Internal")],
    ["xl/media/image1.xml", '<image/>'], ["xl/drawings/drawing1.xml", '<drawing/>'], ["xl/vbaProject.bin", "macro"],
  ]) {
    const unsafe = await alter(bytes, path, xml);
    assert.throws(() => checkXlsxArchive(unsafe, undefined, opts), path);
  }
});

test("official historical workbook preserves 12-column layout and external attachments; malformed historic output is rejected", async t => {
  const bytes = await readFile(official).catch(error => { if (error.code === "ENOENT") { t.skip("Official attachment is available only in the handoff workspace"); return null; } throw error; });
  if (!bytes) return;
  checkXlsxArchive(bytes, undefined, opts);
  const book = new ExcelJS.Workbook(); await book.xlsx.load(bytes as never);
  assert.deepEqual(book.worksheets.map(s => s.name), ["Staging BO", "Staging App Tester", "Staging App Company"]);
  for (const sheet of book.worksheets) assert.deepEqual(BUG_HUNT_COLUMNS.slice(1).map((_, i) => sheet.getCell(1, i + 2).text.trim()), BUG_HUNT_COLUMNS.slice(1));
  await assert.rejects(validateBugHuntReportXlsx(bytes, 280));
});

const webhook = readBugHuntWebhookConfig({ QA_BUG_HUNT_WEBHOOK_URL: "https://routine.example.com/hook", QA_BUG_HUNT_WEBHOOK_SECRET: "synthetic-test-signing-material" });
const runId = randomUUID(), snapshotId = randomUUID(), targetId = randomUUID();
const brief = { environmentId: "staging", startUrl: "https://example.com/", focus: ["functional"], prohibitions: [], instructions: "" } as const;
const run = { runId, status: "scope_locked", deliveryStatus: "not_sent", snapshotHash: "a".repeat(64),
  snapshot: { snapshotId, draftId: randomUUID(), revision: 1, createdAt: new Date().toISOString(), brief,
    policyVersion: "open-readonly-v1", targets: [{ id: targetId, kind: "page", parentId: null, label: "Home", url: brief.startUrl, locator: null, source: "manual", selected: true }] },
  artifact: null, result: null, error: null, version: 1, createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
} as unknown as BugHuntProductionRun;

test("Production brief accepts four environments and rejects unsafe URL literals and cursor injection", () => {
  for (const environmentId of BUG_HUNT_ENVIRONMENTS) assert.ok(bugHuntProductionBrief.safeParse({ ...brief, environmentId }).success);
  for (const startUrl of ["http://example.com/", "https://127.0.0.1/", "https://2130706433/", "https://[::1]/", "https://user@example.com/", "https://service.internal/", "https://example.com/?token=x", "https://example.com/#private", "https://example.com//escape"]) assert.equal(bugHuntProductionBrief.safeParse({ ...brief, startUrl }).success, false, startUrl);
  assert.equal(bugHuntListRunsQuery.safeParse({ limit: 51 }).success, false);
  assert.equal(bugHuntListRunsQuery.safeParse({ before: "now),or(created_at.gt.0)" }).success, false);
});

test("dispatch is signed, stable by run and contains canonical template plus isolated tokens", async () => {
  const d = buildBugHuntDispatch("https://dashboard.example.com", webhook, run, undefined, 123000);
  assert.equal(d.payload.type, "qa.bug_hunt.dispatch");
  assert.equal(d.payload.data.schemaVersion, 2);
  assert.equal(d.headers["x-openbot-signature"], signOpenBotWebhook(webhook.webhookSecret, "123", "qa-bug-hunt:" + runId, d.bytes));
  assert.deepEqual(d.payload.data.reportTemplate.columns, BUG_HUNT_COLUMNS);
  assert.equal(d.payload.data.reportUpload.token, bugHuntReportToken(d.payload.data.callback.token, runId));
  assert.deepEqual(d.payload.data.proofUpload, {
    urlTemplate: `https://dashboard.example.com/api/v1/callbacks/bug-hunt/runs/${runId}/proofs/{bugId}`,
    method: "PUT", maxBytes: 2_097_152, mimeTypes: ["image/png", "image/jpeg", "image/webp"],
  });
  assert.notEqual(d.payload.data.reportUpload.token, bugHuntStorageCapability(webhook.callbackKeyMaterial, runId));
  assert.notEqual(d.payload.data.callback.token, bugHuntCallbackToken(webhook.callbackKeyMaterial, runId, randomUUID()));
  for (const status of [202, 401, 500]) {
    const outcome = await sendBugHuntDispatch("https://dashboard.example.com", webhook, run, undefined, (async (_url, init) => {
      assert.equal(init?.redirect, "error"); return new Response(null, { status });
    }) as typeof fetch);
    assert.equal(outcome.outcome, status === 202 ? "accepted" : status === 401 ? "rejected" : "unknown");
  }
});

test("callback HMAC binds exact body, timestamp, run and snapshot; invalid state/schema rejected", () => {
  const event = { schemaVersion: 2, eventId: randomUUID(), runId, snapshotId, sequence: 1, status: "running" };
  const raw = Buffer.from(JSON.stringify(event)), token = bugHuntCallbackToken(webhook.callbackKeyMaterial, runId, snapshotId);
  const signed = (timestamp: string, body = raw) => new Request("https://dashboard.example.com/api/v1/callbacks/bug-hunt", {
    headers: { "x-qa-timestamp": timestamp, "x-qa-signature": signCallbackPayload(token, timestamp, body) },
  });
  assert.deepEqual(verifyBugHuntCallback(webhook, signed("1000"), raw, event, 1000000).event, event);
  assert.throws(() => verifyBugHuntCallback(webhook, signed("699"), raw, event, 1000000), { code: "UNAUTHORIZED_CALLBACK" });
  assert.throws(() => verifyBugHuntCallback(webhook, signed("1000"), Buffer.concat([raw, Buffer.from(" ")]), event, 1000000), { code: "UNAUTHORIZED_CALLBACK" });
  assert.equal(bugHuntCallback.safeParse({ ...event, sequence: 2 }).success, false);
  assert.equal(bugHuntCallback.safeParse({ ...event, ownerId: randomUUID() }).success, false);
});

test("Storage retry uses identical bytes after partial failure, does not overwrite or redispatch", async () => {
  const bytes = await report(), sha = bugHuntSha(bytes), calls: string[] = [];
  const row = { file_name: "Bug Report.xlsx", sha256: sha, size_bytes: bytes.length, ready_at: null, object_name: "owner/run/report.xlsx" };
  let stored: Blob | null = null, finishFailed = true;
  const client = { rpc: async (name: string, args: Record<string, unknown>) => {
    calls.push(name);
    if (name === "qa_reserve_bug_hunt_artifact") {
      if (args.p_sha !== sha) return { error: { code: "PT409", message: "ARTIFACT_CONFLICT" } };
      return { data: { artifact: row, replay: Boolean(stored) } };
    }
    if (finishFailed) { finishFailed = false; return { error: { code: "PT503", message: "ARTIFACT_STORAGE_UNAVAILABLE" } }; }
    return { data: { artifact: { ...row, ready_at: "now" }, replay: false } };
  }, storage: { from: () => ({ upload: async (_path: string, data: Uint8Array, options: { upsert: boolean }) => {
    assert.equal(options.upsert, false);
    if (stored) return { error: { status: 409 } };
    stored = new Blob([data as BlobPart]); return { error: null };
  }, download: async () => ({ data: stored }) }) } } as unknown as SupabaseClient;
  await assert.rejects(storeBugHuntReport(client, runId, bytes, sha), { code: "ARTIFACT_STORAGE_UNAVAILABLE" });
  assert.equal((await storeBugHuntReport(client, runId, bytes, sha)).replay, true);
  await assert.rejects(storeBugHuntReport(client, runId, bytes, "b".repeat(64)), { code: "ARTIFACT_CONFLICT" });
  assert.ok(calls.every(name => !/dispatch|start/.test(name)));
});

test("Production routes are active with safe setup errors and fixture routes stay 404 even with fixture flags", async t => {
  const previous = { ...process.env };
  t.after(() => { for (const key of ["NODE_ENV", "QA_BUG_HUNT_FIXTURE", "QA_BUG_HUNT_PERSISTENCE_PREVIEW", "QA_APP_ORIGIN", "NEXT_PUBLIC_SUPABASE_URL"]) { if (previous[key] === undefined) delete process.env[key]; else process.env[key] = previous[key]; } });
  Object.assign(process.env, { NODE_ENV: "production", QA_BUG_HUNT_FIXTURE: "1", QA_BUG_HUNT_PERSISTENCE_PREVIEW: "1" });
  delete process.env.NEXT_PUBLIC_SUPABASE_URL;
  const id = randomUUID();
  for (const path of ["/drafts", "/runs", `/runs/${id}`, `/runs/${id}/report.xlsx`, `/runs/${id}/retry`, `/runs/${id}/reconcile`]) {
    const r = await handleBugHunt(new Request("https://dashboard.example.com/api/v1/bug-hunts" + path));
    assert.equal(r.status, 503); assert.equal((await r.json()).error.code, "SETUP_REQUIRED");
  }
  for (const path of [`/runs/${id}/fixture/result`, `/runs/${id}/fixture/report`]) {
    const r = await handleBugHunt(new Request("https://dashboard.example.com/api/v1/bug-hunts" + path));
    assert.equal(r.status, 404); assert.equal((await r.json()).error.code, "ROUTE_NOT_FOUND");
  }
  assert.equal((await handleBugHuntCallback(new Request("https://dashboard.example.com/api/v1/callbacks/bug-hunt"))).status, 503);
});

test("Production API contract: signed start, callback, zero-bug upload retry, list, owner-only download and fixture-page denial", async t => {
  const { default: FixturePage } = await import("../src/app/bug-hunt/fixture/page");
  const origin = "https://dashboard.example.com", authOrigin = "https://fixture-auth.example.com";
  const owner = randomUUID(), other = randomUUID(), draftId = run.snapshot.draftId;
  const env = { NODE_ENV: "production", QA_BUG_HUNT_FIXTURE: "1", QA_BUG_HUNT_PERSISTENCE_PREVIEW: "1",
    QA_APP_ORIGIN: origin, NEXT_PUBLIC_SUPABASE_URL: authOrigin, NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY: "sb_publishable_synthetic",
    QA_BUG_HUNT_WEBHOOK_URL: webhook.webhookUrl, QA_BUG_HUNT_WEBHOOK_SECRET: webhook.webhookSecret, QA_BUG_HUNT_CALLBACK_SECRET: "" };
  const old = Object.fromEntries(Object.keys(env).map(key => [key, process.env[key]])); Object.assign(process.env, env);
  t.after(() => { for (const [key, value] of Object.entries(old)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; } });
  await assert.rejects(FixturePage({ searchParams: Promise.resolve({}) }), { digest: "NEXT_HTTP_ERROR_FALLBACK;404" });
  const bytes = await report(), sha = bugHuntSha(bytes), storedRun = structuredClone(run);
  let object: Uint8Array | null = null, row: Record<string, unknown> | null = null, finishFailure = true, dispatchCount = 0;
  let delivery: ReturnType<typeof buildBugHuntDispatch>["payload"]["data"] | null = null;
  const clientCalls: string[] = [];
  t.mock.method(globalThis, "fetch", async (input: string | URL | Request, init?: RequestInit) => {
    const u = new URL(input instanceof Request ? input.url : input), h = new Headers(init?.headers);
    clientCalls.push(u.pathname);
    if (u.origin === new URL(webhook.webhookUrl).origin) {
      dispatchCount++;
      const body = Buffer.from(String(init?.body instanceof Uint8Array ? Buffer.from(init.body).toString() : init?.body));
      assert.equal(h.get("x-openbot-signature"), signOpenBotWebhook(webhook.webhookSecret, h.get("x-openbot-timestamp")!, h.get("x-openbot-delivery-id")!, body));
      delivery = JSON.parse(body.toString()).data;
      return new Response(null, { status: 202 });
    }
    assert.equal(u.origin, authOrigin, "Only mocked Auth/REST/Storage and webhook may be contacted");
    const isOwner = h.get("authorization") === "Bearer synthetic-a";
    if (u.pathname === "/auth/v1/user") return Response.json({ id: isOwner ? owner : other });
    if (u.pathname === "/rest/v1/qa_members") return Response.json([{ active: true }]);
    if (u.pathname === "/rest/v1/qa_bug_hunt_runs") {
      assert.equal(u.searchParams.get("owner_id"), "eq." + (isOwner ? owner : other));
      const projection = { run_id: runId, status: storedRun.status, delivery_status: storedRun.deliveryStatus,
        result: storedRun.result, last_error: null, version: 3, created_at: run.createdAt, updated_at: run.updatedAt,
        snapshot: { snapshot: run.snapshot, sha256: run.snapshotHash }, artifact: row };
      if (!u.searchParams.has("run_id")) return Response.json(isOwner ? [projection] : []);
      return Response.json(isOwner ? projection : null);
    }
    if (u.pathname.startsWith("/rest/v1/rpc/")) {
      const name = u.pathname.split("/").at(-1), value = JSON.parse(String(init?.body));
      if (name === "qa_bug_hunt_start") return Response.json({ runId, status: "scope_locked", snapshotId, snapshotHash: run.snapshotHash, replay: false });
      if (name === "qa_bug_hunt_claim_dispatch") {
        assert.equal(value.p_callback_token_hash, bugHuntSha(bugHuntCallbackToken(webhook.callbackKeyMaterial, runId, snapshotId)));
        return Response.json({ attemptId: randomUUID(), replay: false, status: "scope_locked", deliveryStatus: "sending" });
      }
      if (name === "qa_bug_hunt_record_webhook_outcome") {
        assert.equal(value.p_outcome, "accepted"); storedRun.status = "dispatched"; storedRun.deliveryStatus = "accepted";
        return Response.json({ runId, status: "dispatched", deliveryStatus: "accepted", replay: false });
      }
      if (name === "qa_apply_bug_hunt_callback") {
        assert.equal(value.p_callback_token, delivery!.callback.token);
        storedRun.result = value.p_event.result; storedRun.status = "report_pending";
        return Response.json({ runId, status: "report_pending", replay: false, applied: true });
      }
      assert.equal(h.get("x-qa-storage-capability"), bugHuntStorageCapability(webhook.callbackKeyMaterial, runId));
      if (name === "qa_bug_hunt_upload_context") return Response.json({ snapshotId, status: storedRun.status, verifiedBugCount: storedRun.result?.verifiedBugCount });
      if (name === "qa_reserve_bug_hunt_artifact") {
        if (row && row.sha256 !== value.p_sha) return Response.json({ code: "PT409", message: "ARTIFACT_CONFLICT" }, { status: 409 });
        const replay = Boolean(row);
        row ??= { file_name: "Bug Report.xlsx", size_bytes: bytes.length, sha256: sha, object_name: `${owner}/${runId}/report.xlsx`, ready_at: null };
        return Response.json({ artifact: row, replay });
      }
      if (name === "qa_finish_bug_hunt_artifact") {
        if (finishFailure) { finishFailure = false; return Response.json({ code: "PT503", message: "ARTIFACT_STORAGE_UNAVAILABLE" }, { status: 503 }); }
        assert.ok(object); row!.ready_at = new Date().toISOString(); storedRun.status = "ready";
        return Response.json({ artifact: row, replay: false });
      }
      assert.fail("Unexpected RPC " + name);
    }
    if (u.pathname.startsWith("/storage/v1/object/")) {
      if (u.pathname.includes("/authenticated/")) return Response.json({ error: "AccessDenied" }, { status: 403 });
      assert.equal(h.get("x-qa-storage-capability"), bugHuntStorageCapability(webhook.callbackKeyMaterial, runId));
      if (init?.method === "POST") {
        assert.equal(h.get("x-upsert"), "false");
        if (object) return Response.json({ message: "Already exists", statusCode: "409" }, { status: 409 });
        const body = init?.body;
        object = body instanceof Blob ? new Uint8Array(await body.arrayBuffer()) : body instanceof ArrayBuffer ? new Uint8Array(body) : body as Uint8Array;
        // supabase-js uses FormData for browser File, Uint8Array for the server upload.
        assert.ok(object); return Response.json({ Key: String(row!.object_name), Id: randomUUID() });
      }
      return new Response(new Uint8Array(object!), { headers: { "content-type": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" } });
    }
    assert.fail("Unexpected mock request " + u.pathname);
  });
  const owned = (path: string, method = "GET", body?: unknown, actor = "a") => {
    const session = { access_token: "synthetic-" + actor, refresh_token: "synthetic-refresh", expires_at: Math.floor(Date.now() / 1000) + 3600,
      user: { id: actor === "a" ? owner : other } };
    return handleBugHunt(new Request(origin + "/api/v1/bug-hunts" + path, { method, headers: {
      host: new URL(origin).host, origin, "content-type": "application/json", "idempotency-key": randomUUID(),
      cookie: "sb-fixture-auth-auth-token=base64-" + Buffer.from(JSON.stringify(session)).toString("base64url"),
    }, body: body === undefined ? undefined : JSON.stringify(body) }));
  };
  const start = await owned(`/drafts/${draftId}/runs`, "POST", { revision: 1 });
  assert.equal(start.status, 201, JSON.stringify(await start.clone().json()));
  assert.equal((await start.json()).status, "dispatched"); assert.equal(dispatchCount, 1);
  assert.equal((await owned(`/runs/${runId}/report.xlsx`)).status, 409);
  const result = { targets: [{ targetId, status: "checked", reason: null }], verifiedBugCount: 0, verifiedBugs: [],
    needsConfirmation: [], nextRunSuggestions: [], summaryMessage: BUG_HUNT_ZERO_MESSAGE };
  const event = { schemaVersion: 2, eventId: randomUUID(), runId, snapshotId, sequence: 2, status: "result_submitted", result };
  const raw = Buffer.from(JSON.stringify(event)), timestamp = String(Math.floor(Date.now() / 1000));
  const callback = () => new Request(origin + "/api/v1/callbacks/bug-hunt", { method: "POST", headers: { host: new URL(origin).host,
    "content-type": "application/json", "x-qa-timestamp": timestamp, "x-qa-signature": signCallbackPayload(delivery!.callback.token, timestamp, raw) }, body: raw });
  const invalid = callback(); invalid.headers.set("origin", origin);
  assert.equal((await handleBugHuntCallback(invalid)).status, 403);
  const badSignature = callback(); badSignature.headers.set("x-qa-signature", "sha256=" + "0".repeat(64));
  const callsBefore = clientCalls.length;
  assert.equal((await handleBugHuntCallback(badSignature)).status, 401); assert.equal(clientCalls.length, callsBefore);
  assert.equal((await handleBugHuntCallback(callback())).status, 200);
  const upload = (token?: string) => {
    const form = new FormData(); form.set("file", new File([new Uint8Array(bytes)], "Bug Report.xlsx")); form.set("sha256", sha);
    return handleBugHuntCallback(new Request(origin + `/api/v1/callbacks/bug-hunt/runs/${runId}/report`, { method: "PUT", headers: {
      host: new URL(origin).host, authorization: "Bearer " + (token ?? delivery!.reportUpload.token),
    }, body: form }));
  };
  assert.equal((await upload("0".repeat(64))).status, 401);
  assert.equal((await upload()).status, 503);
  const retried = await upload(); assert.equal(retried.status, 200, JSON.stringify(await retried.clone().json()));
  assert.equal((await retried.json()).replay, true); assert.equal(dispatchCount, 1);
  const listed = await owned("/runs?limit=1");
  assert.equal(listed.status, 200);
  const list = await listed.json(); assert.equal(list.runs[0].status, "ready"); assert.equal(list.nextCursor, null);
  assert.equal(JSON.stringify(list).includes("callback_token"), false);
  assert.equal((await owned(`/runs/${runId}/report.xlsx`, "GET", undefined, "b")).status, 404);
  const downloaded = await owned(`/runs/${runId}/report.xlsx`);
  assert.equal(downloaded.status, 200, JSON.stringify(await downloaded.clone().text()));
  assert.equal(downloaded.headers.get("content-disposition"), 'attachment; filename="Bug Report.xlsx"');
  assert.equal(bugHuntSha(Buffer.from(await downloaded.arrayBuffer())), sha);
});
