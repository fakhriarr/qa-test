import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { test, type TestContext } from "node:test";
import ExcelJS from "exceljs";
import { GET, POST, PUT } from "../src/app/api/v1/bug-hunts/[...path]/route";
import { BUG_HUNT_FIXTURE_COLUMNS as BUG_HUNT_COLUMNS, BUG_HUNT_FIXTURE as fixture, BUG_HUNT_ZERO_MESSAGE, type BugHuntBrief, type BugHuntBug } from "../src/contracts/bug-hunt";

const appOrigin = "https://dashboard.example.test";
const fixtureAuth = "https://fixture-auth.example.test";
const owners = { a: randomUUID(), b: randomUUID(), inactive: randomUUID() };
const base = "/api/v1/bug-hunts";
const brief: BugHuntBrief = {
  environmentId: fixture.environmentId, startUrl: fixture.startUrl, prohibitions: ["Jangan submit form."],
  instructions: "Gunakan data fixture.", focus: ["functional"],
};
const sha = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");
type Actor = keyof typeof owners | null;

function setup(t: TestContext, rpc?: (url: URL, init?: RequestInit) => Response) {
  t.mock.method(globalThis, "fetch", async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : input);
    assert.equal(url.origin, fixtureAuth, "Tidak ada permintaan jaringan ke target fixture.");
    const actor = new Headers(init?.headers).get("authorization")?.replace("Bearer synthetic-", "") as keyof typeof owners;
    const owner = owners[actor];
    if (!owner) return Response.json({ message: "Unauthorized" }, { status: 401 });
    if (url.pathname === "/auth/v1/user") return Response.json({ id: owner, email: actor + "@example.test" });
    if (url.pathname === "/rest/v1/qa_members") {
      assert.equal(url.searchParams.get("user_id"), "eq." + owner);
      return Response.json([{ active: actor !== "inactive" }]);
    }
    if (rpc && url.pathname.startsWith("/rest/v1/rpc/")) return rpc(url, init);
    assert.fail("Endpoint tak terduga: " + url.pathname);
  });
  const env = {
    NODE_ENV: "test", QA_BUG_HUNT_FIXTURE: "1", QA_BUG_HUNT_PERSISTENCE_PREVIEW: "", QA_APP_ORIGIN: appOrigin,
    NEXT_PUBLIC_SUPABASE_URL: fixtureAuth, NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY: "sb_publishable_fixture",
  };
  const old = Object.fromEntries(Object.keys(env).map(key => [key, process.env[key]]));
  Object.assign(process.env, env);
  t.after(() => {
    for (const [key, value] of Object.entries(old)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
  return async function call(method: "GET" | "POST" | "PUT", path: string, value?: unknown,
    actor: Actor = "a", extraHeaders: Record<string, string> = {}) {
    const headers = new Headers({ host: new URL(appOrigin).host, origin: appOrigin, ...extraHeaders });
    if (actor) {
      const session = { access_token: "synthetic-" + actor, refresh_token: "fixture-refresh",
        expires_at: Math.floor(Date.now() / 1000) + 3600, user: { id: owners[actor] } };
      headers.set("cookie", "sb-fixture-auth-auth-token=base64-" + Buffer.from(JSON.stringify(session)).toString("base64url"));
    }
    let body: BodyInit | undefined;
    if (value instanceof FormData) body = value;
    else if (value !== undefined) {
      headers.set("content-type", "application/json");
      body = JSON.stringify(value);
    }
    const request = new Request(appOrigin + base + path, { method, headers, body });
    return { GET, POST, PUT }[method](request);
  };
}
type Call = ReturnType<typeof setup>;

async function json(response: Response, expected: number) {
  const value = await response.json();
  assert.equal(response.status, expected, JSON.stringify(value));
  assert.match(response.headers.get("cache-control") ?? "", /no-store/);
  return value;
}

async function makeDraft(call: Call, input = brief) {
  return json(await call("POST", "/drafts", { brief: input }), 201);
}

async function selectedDraft(call: Call) {
  const { draftId, revision } = await makeDraft(call);
  const scope = "/drafts/" + draftId;
  const scan = await json(await call("POST", scope + "/scans", { revision }), 200);
  const draft = await json(await call("PUT", scope, { revision, brief, targets: scan.targets }), 200);
  return { scope, draft, scan };
}

async function startRun(call: Call, scope: string, revision: number) {
  const start = await json(await call("POST", scope + "/runs", { revision }, "a", { "idempotency-key": randomUUID() }), 201);
  return "/runs/" + start.runId;
}

async function resultFor(call: Call, scenario: "one_bug" | "zero_bugs", simulateUploadFailure = false) {
  const { scope, draft } = await selectedDraft(call);
  const run = await startRun(call, scope, draft.revision);
  const state = await json(await call("POST", run + "/fixture/result", { scenario, simulateUploadFailure }), 200);
  const response = await call("GET", run + "/fixture/report");
  assert.equal(response.status, 200);
  const bytes = new Uint8Array(await response.arrayBuffer());
  assert.equal(response.headers.get("x-bug-hunt-sha256"), sha(bytes));
  return { run, state, bytes };
}

function report(bytes: Uint8Array, digest = sha(bytes)) {
  const form = new FormData();
  form.set("file", new File([new Uint8Array(bytes)], "Bug Report.xlsx"));
  form.set("sha256", digest);
  form.set("resultVersion", "1");
  return form;
}

async function rewritten(bug: BugHuntBug, changes: { wrongEvidence?: boolean; formula?: boolean; definedName?: boolean } = {}) {
  const workbook = new ExcelJS.Workbook();
  workbook.creator = "Alternative test workbook";
  const sheet = workbook.addWorksheet("Bug Report (fixture)");
  sheet.addRow([fixture.templateLabel]);
  sheet.addRow([...BUG_HUNT_COLUMNS]);
  sheet.addRow(BUG_HUNT_COLUMNS.map(field => field === "evidence" && changes.wrongEvidence ? "wrong evidence" : bug[field]));
  if (changes.formula) sheet.getCell("G3").value = { formula: "1+1", result: 2 };
  if (changes.definedName) workbook.definedNames.add("'Bug Report (fixture)'!$A$1", "UnexpectedRange");
  return new Uint8Array(await workbook.xlsx.writeBuffer());
}

test("Bug Hunt fixture requires explicit dev/test, app origin, active membership and no client owner", async t => {
  const call = setup(t);
  Object.assign(process.env, { NODE_ENV: "production" });
  await json(await call("POST", "/drafts", { brief }), 400);
  Object.assign(process.env, { NODE_ENV: "test" });
  delete process.env.QA_BUG_HUNT_FIXTURE;
  await json(await call("POST", "/drafts", { brief }), 400);
  process.env.QA_BUG_HUNT_FIXTURE = "1";
  await json(await call("POST", "/drafts", { brief }, "a", { origin: "https://other.example.test" }), 403);
  await json(await call("POST", "/drafts", { brief }, null), 401);
  await json(await call("POST", "/drafts", { brief }, "inactive"), 403);
  const invalid = await json(await call("POST", "/drafts", { brief, ownerId: owners.b }), 400);
  assert.ok(invalid.error.fields.length);
  const denied = await json(await call("POST", "/drafts", { brief: { ...brief, startUrl: "https://outside.example.test/" } }), 422);
  assert.equal(denied.error.code, "SCOPE_DENIED");
});

test("fixture scan offers nested targets and manual fallback without target network access", async t => {
  const call = setup(t);
  const { scan } = await selectedDraft(call);
  assert.equal(scan.partial, true);
  assert.deepEqual(scan.targets.map((target: { kind: string }) => target.kind).sort(),
    ["anchor", "page", "page", "popup_trigger", "section"]);
  const page = scan.targets.find((target: { url: string; kind: string }) => target.url === fixture.startUrl && target.kind === "page");
  assert.ok(scan.targets.filter((target: { parentId: string | null }) => target.parentId).every(
    (target: { parentId: string }) => target.parentId === page.id));
  const { draftId } = await makeDraft(call, { ...brief, startUrl: fixture.unavailableUrl });
  const scope = "/drafts/" + draftId;
  const failed = await json(await call("POST", scope + "/scans", { revision: 1 }), 422);
  assert.equal(failed.error.code, "SCAN_UNAVAILABLE");
  const targets = [{ ...page, id: randomUUID(), url: fixture.unavailableUrl, source: "manual" }];
  const saved = await json(await call("PUT", scope, { revision: 1, brief: { ...brief, startUrl: fixture.unavailableUrl }, targets }), 200);
  const run = await startRun(call, scope, saved.revision);
  assert.deepEqual((await json(await call("GET", run), 200)).snapshot.targets, targets);
  await json(await call("PUT", scope, { revision: 1, brief, targets }), 409);
});

test("concurrent start and replay preserve snapshot, enforce revisions, isolate owner", async t => {
  const call = setup(t);
  const { scope, draft } = await selectedDraft(call);
  await json(await call("GET", scope, undefined, "b"), 404);
  const revision = draft.revision;
  const key = { "idempotency-key": randomUUID() };
  const requests = await Promise.all([
    call("POST", scope + "/runs", { revision }, "a", key),
    call("POST", scope + "/runs", { revision }, "a", key),
  ]);
  assert.deepEqual(requests.map(response => response.status).sort(), [200, 201]);
  const [first, second] = await Promise.all(requests.map(response => response.json()));
  assert.equal(first.runId, second.runId);
  assert.equal(first.snapshotHash, second.snapshotHash);
  assert.deepEqual([first.replay, second.replay].sort(), [false, true]);
  const run = "/runs/" + first.runId;
  await json(await call("GET", run, undefined, "b"), 404);
  await json(await call("GET", run + "/report.xlsx"), 404);
  await json(await call("PUT", scope, { revision, brief: { ...brief, focus: [] }, targets: [] }), 200);
  await json(await call("POST", scope + "/runs", { revision }, "a", key), 200);
  const conflict = await json(await call("POST", scope + "/runs", { revision: revision + 1 }, "a", key), 409);
  assert.equal(conflict.error.code, "IDEMPOTENCY_CONFLICT");
  await json(await call("POST", scope + "/runs", { revision }, "a", { "idempotency-key": randomUUID() }), 409);
  await json(await call("POST", scope + "/runs", { revision: revision + 1 }, "a", { "idempotency-key": randomUUID() }), 422);
  const state = await json(await call("GET", run), 200);
  assert.deepEqual(state.snapshot.brief, brief);
  assert.deepEqual(state.snapshot.targets, draft.targets.filter((target: { selected: boolean }) => target.selected));
  assert.equal(state.snapshotHash, first.snapshotHash);
});

test("fixture records statuses and validates XLSX before owner-only download; identical retry is safe", async t => {
  const call = setup(t);
  const { run, state, bytes } = await resultFor(call, "one_bug", true);
  assert.equal(state.result.mode, "fixture");
  assert.equal(state.status, "report_pending");
  assert.deepEqual(state.result.targets.map((target: { status: string }) => target.status),
    ["checked", "skipped", "blocked", "checked"]);
  assert.ok(state.result.targets[1].reason && state.result.targets[2].reason);
  assert.equal(state.result.needsConfirmation.length, 1);
  assert.equal(state.result.nextRunSuggestions.length, 1);
  assert.ok(!state.snapshot.targets.some((target: { url: string }) => target.url === state.result.nextRunSuggestions[0].url));
  await json(await call("POST", run + "/fixture/result", { scenario: "zero_bugs" }), 409);
  await json(await call("GET", run + "/fixture/report", undefined, "b"), 404);
  await json(await call("PUT", run + "/fixture/report", report(bytes), "b"), 404);
  const upload = (payload: FormData) => call("PUT", run + "/fixture/report", payload);
  const mismatch = await json(await upload(report(bytes, "0".repeat(64))), 422);
  assert.equal(mismatch.error.code, "HASH_MISMATCH");
  for (const bad of [Buffer.from("not an xlsx"), await rewritten(state.result.verifiedBugs[0], { wrongEvidence: true }),
    await rewritten(state.result.verifiedBugs[0], { formula: true }),
    await rewritten(state.result.verifiedBugs[0], { definedName: true })]) {
    const rejection = await json(await upload(report(bad)), 422);
    assert.equal(rejection.error.code, "INVALID_WORKBOOK");
  }
  await json(await upload(report(bytes)), 503);
  assert.deepEqual((await json(await call("GET", run), 200)).result, state.result);
  const alternative = await rewritten(state.result.verifiedBugs[0]);
  assert.notEqual(sha(alternative), sha(bytes));
  await json(await upload(report(alternative)), 409);
  await json(await call("GET", run + "/report.xlsx"), 404);
  const concurrent = await Promise.all([upload(report(bytes)), upload(report(bytes))]);
  const accepted = await Promise.all(concurrent.map(response => json(response, 200)));
  assert.deepEqual(accepted.map(item => item.replay).sort(), [false, true]);
  await json(await upload(report(alternative)), 409);
  assert.equal((await json(await call("GET", run), 200)).status, "ready");
  await json(await call("GET", run + "/report.xlsx", undefined, "b"), 404);
  const download = await call("GET", run + "/report.xlsx");
  assert.equal(download.status, 200);
  assert.equal(download.headers.get("content-disposition"), 'attachment; filename="Bug Report.xlsx"');
  assert.deepEqual(new Uint8Array(await download.arrayBuffer()), bytes);
});

test("zero verified bugs still require a valid workbook and produce the exact summary", async t => {
  const call = setup(t);
  const { run, state, bytes } = await resultFor(call, "zero_bugs");
  assert.deepEqual(state.result.verifiedBugs, []);
  assert.equal(state.result.summaryMessage, BUG_HUNT_ZERO_MESSAGE);
  const workbook = new ExcelJS.Workbook();
  await workbook.xlsx.load(bytes.buffer as ArrayBuffer);
  assert.equal(workbook.worksheets[0].rowCount, 2);
  assert.equal(workbook.worksheets[0].getCell("A1").value, fixture.templateLabel);
  await json(await call("GET", run + "/report.xlsx"), 404);
  await json(await call("PUT", run + "/fixture/report", report(bytes)), 200);
  const ready = await json(await call("GET", run), 200);
  assert.equal(ready.status, "ready");
  assert.equal(ready.result.summaryMessage, "Tidak ada bug terverifikasi pada cakupan yang diperiksa.");
});

test("Production activates normal draft routes, blocks fixture routes and checks webhook before lock", async t => {
  const draftId = randomUUID(), runId = randomUUID();
  const approvedBrief = { ...brief, environmentId: "staging", startUrl: "https://approved.example.com/" };
  const called: string[] = [];
  const call = setup(t, (url, init) => {
    const name = url.pathname.split("/").at(-1)!;
    called.push(name);
    assert.equal(name, "qa_bug_hunt_write_draft");
    const value = JSON.parse(String(init?.body));
    assert.deepEqual(value, { p_id: null, p_revision: null, p_brief: approvedBrief, p_targets: [] });
    return Response.json({ draftId, revision: 1 });
  });
  Object.assign(process.env, { NODE_ENV: "production", QA_BUG_HUNT_PERSISTENCE_PREVIEW: "1" });
  const result = await call("POST", "/drafts", { brief: approvedBrief });
  assert.equal(result.headers.get("x-bug-hunt-mode"), "production");
  assert.deepEqual(await json(result, 201), { draftId, revision: 1 });
  const previous = process.env.QA_BUG_HUNT_WEBHOOK_URL;
  delete process.env.QA_BUG_HUNT_WEBHOOK_URL;
  t.after(() => { if (previous === undefined) delete process.env.QA_BUG_HUNT_WEBHOOK_URL; else process.env.QA_BUG_HUNT_WEBHOOK_URL = previous; });
  const started = await json(await call("POST", "/drafts/" + draftId + "/runs", { revision: 1 }, "a",
    { "idempotency-key": randomUUID() }), 503);
  assert.equal(started.error.code, "WEBHOOK_UNCONFIGURED");
  await json(await call("POST", "/runs/" + runId + "/fixture/result", { scenario: "one_bug" }), 404);
  await json(await call("PUT", "/runs/" + runId + "/fixture/report"), 404);
  assert.deepEqual(called, ["qa_bug_hunt_write_draft"]);
});
