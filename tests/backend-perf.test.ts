import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import * as overview from "../src/app/api/v1/overview/bootstrap/route";
import * as testing from "../src/app/api/v1/testing/bootstrap/route";
import * as hunt from "../src/app/api/v1/bug-hunts/[...path]/route";
import { handleRequest } from "../src/server/api";
import { timedSupabaseFetch, timeStage, withServerTiming } from "../src/server/server-timing";
import {
  assertPerfRoutesConfig, assertTiming, olderRunId, perfOverview, perfRunBootstrap, perfRunId, perfRuns,
  perfSummary, perfTesting, perfTime, perfUpstream, perfUser,
} from "./support/backend-perf-upstream";

const origin = "https://dashboard.example.test", upstreamOrigin = "https://perf-db.example.test";

function setup(t: TestContext) {
  const env = {
    NEXT_PUBLIC_SUPABASE_URL: upstreamOrigin, NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY: "sb_publishable_perf",
    QA_APP_ORIGIN: origin, QA_BUG_HUNT_FIXTURE: "0",
  };
  const old = Object.fromEntries(Object.keys(env).map(key => [key, process.env[key]]));
  Object.assign(process.env, env);
  t.after(() => {
    for (const [key, value] of Object.entries(old)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
  const upstream = perfUpstream(upstreamOrigin);
  t.mock.method(globalThis, "fetch", (input: string | Request | URL, init?: RequestInit) => {
    const request = new Request(input, init);
    assert.equal(new URL(request.url).origin, upstreamOrigin);
    return upstream.fetchUpstream(request);
  });
  const get = (path: string, actor: string | null = "owner") => {
    const headers = new Headers({ host: new URL(origin).host });
    if (actor) headers.set("cookie", upstream.cookie(actor));
    const request = new Request(origin + path, { headers });
    if (path.startsWith(perfRuns)) return hunt.GET(request);
    if (path.startsWith(perfOverview)) return overview.GET(request);
    if (path.startsWith(perfTesting)) return testing.GET(request);
    return handleRequest(request);
  };
  return { ...upstream, get };
}

const authCalls = ["/auth/v1/user", "/rest/v1/qa_members"];

test("new Next.js routes use dynamic Node GET handlers and Vercel selects Seoul", async () => {
  for (const route of [overview, testing, hunt]) {
    assert.equal(route.dynamic, "force-dynamic");
    assert.equal(route.runtime, "nodejs");
    assert.equal(typeof route.GET, "function");
  }
  await assertPerfRoutesConfig();
});

test("Bug Hunt summary selects minimal snapshot fields, scopes owner and preserves cursor and default detail", async t => {
  const { get } = setup(t);
  const first = await get(perfRuns + "?view=summary&limit=1");
  assert.equal(first.status, 200);
  assertTiming(first);
  const page = await first.json();
  assert.deepEqual(page, { runs: [perfSummary], nextCursor: { before: perfTime, beforeId: perfRunId } });
  assert.doesNotMatch(JSON.stringify(page), /result|verifiedBugs|snapshot|private example instructions/);
  const cursor = new URLSearchParams({ view: "summary", limit: "1", ...page.nextCursor });
  assert.deepEqual(await (await get(perfRuns + "?" + cursor)).json(),
    { runs: [{ ...perfSummary, runId: olderRunId }], nextCursor: null });
  assert.deepEqual(await (await get(perfRuns + "?view=summary", "other")).json(), { runs: [], nextCursor: null });
  const legacy = await (await get(perfRuns)).json();
  assert.equal(legacy.runs[0].result.verifiedBugs[0].title, "detailed finding");
  assert.equal(legacy.runs[0].snapshot.brief.instructions, "private example instructions");
  for (const suffix of ["?view=full", "?view=summary&view=summary", "?view=summary&before=" + perfTime]) {
    assert.equal((await get(perfRuns + suffix)).status, 400);
  }
});

test("Overview authenticates once, loads four feeds together and preserves optional feed failures", async t => {
  const { get, expectParallel, calls, failFeed } = setup(t);
  const data = ["/rest/v1/qa_request_drafts", "/rest/v1/qa_jobs", "/rest/v1/qa_test_runs", "/rest/v1/qa_bug_hunt_runs"];
  expectParallel(...data);
  const response = await get(perfOverview);
  assert.equal(response.status, 200);
  assertTiming(response);
  const result = await response.json();
  assert.deepEqual(Object.keys(result).sort(), ["bugHuntRuns", "drafts", "jobs", "runs", "user"]);
  assert.deepEqual(result.user, perfUser);
  assert.equal(result.drafts[0].draftId, perfRunId);
  assert.deepEqual(result.bugHuntRuns[0], perfSummary);
  assert.deepEqual(calls.slice(0, 2), authCalls);
  assert.deepEqual(calls.slice(2).sort(), data.sort());
  calls.length = 0;
  failFeed("/rest/v1/qa_test_runs");
  const withoutRuns = await get(perfOverview);
  assert.equal(withoutRuns.status, 200);
  assert.equal((await withoutRuns.json()).runs, null);
});

test("Testing bootstrap authenticates once, reads environments once and issues six data queries in parallel", async t => {
  const { get, expectParallel, calls } = setup(t);
  const data = ["/rest/v1/qa_test_environments", "/rest/v1/qa_artifacts", "/rest/v1/qa_artifact_versions", "/rest/v1/qa_jobs",
    "/rest/v1/qa_bug_report_drafts", "/rest/v1/qa_test_runs"];
  expectParallel(...data);
  const response = await get(perfTesting);
  assert.equal(response.status, 200);
  assertTiming(response);
  const result = await response.json();
  assert.deepEqual(Object.keys(result).sort(), ["bugDrafts", "catalog", "environments", "runs", "user"]);
  assert.deepEqual(result.user, perfUser);
  assert.equal(result.environments[0].environmentId, result.catalog.selectedEnvironmentId);
  assert.deepEqual(Object.keys(result.catalog).sort(), ["existingSources", "scenarios", "selectedEnvironmentId", "stagingScenarios"]);
  assert.deepEqual(calls.slice(0, 2), authCalls);
  assert.deepEqual(calls.slice(2).sort(), data.sort());
});

test("Bug Hunt run bootstrap reads detail and proof metadata in parallel and preserves the detail 404", async t => {
  const { get, expectParallel, calls } = setup(t);
  expectParallel("/rest/v1/qa_bug_hunt_runs", "/rest/v1/rpc/qa_bug_hunt_list_proofs");
  const response = await get(perfRunBootstrap);
  assert.equal(response.status, 200);
  assertTiming(response);
  const result = await response.json();
  assert.deepEqual(Object.keys(result).sort(), ["proofs", "run", "user"]);
  assert.deepEqual(result.user, perfUser);
  assert.equal(result.run.runId, perfRunId);
  assert.deepEqual(result.proofs, []);
  assert.deepEqual(calls.slice(0, 2), authCalls);
  assert.deepEqual(calls.slice(2).sort(), ["/rest/v1/qa_bug_hunt_runs", "/rest/v1/rpc/qa_bug_hunt_list_proofs"]);
  for (const [runId, actor] of [[perfRunId, "other"], ["11111111-1111-4111-8111-111111111119", "owner"]]) {
    const bootstrap = await get(`${perfRuns}/${runId}/bootstrap`, actor);
    const detail = await get(`${perfRuns}/${runId}`, actor);
    assert.equal(bootstrap.status, 404);
    assert.equal(detail.status, 404);
    assertTiming(bootstrap);
    const a = (await bootstrap.json()).error, b = (await detail.json()).error;
    assert.deepEqual([a.code, a.message], [b.code, b.message]);
  }
});

test("Bootstrap access errors never read data, and refresh cookies are applied on success", async t => {
  const { get, calls } = setup(t);
  for (const path of [perfOverview, perfTesting, perfRunBootstrap]) {
    calls.length = 0;
    const anonymous = await get(path, null);
    assert.equal(anonymous.status, 401);
    assert.equal((await anonymous.json()).error.code, "AUTH_REQUIRED");
    assertTiming(anonymous);
    assert.deepEqual(calls, []);
    const inactive = await get(path, "inactive");
    assert.equal(inactive.status, 403);
    assert.equal((await inactive.json()).error.code, "MEMBERSHIP_REQUIRED");
    assertTiming(inactive);
    assert.deepEqual(calls, authCalls);
  }
  calls.length = 0;
  const refreshed = await get(perfOverview, "expired");
  assert.equal(refreshed.status, 200);
  assert.ok(refreshed.headers.get("set-cookie")?.includes("sb-perf-db-auth-token"));
  assert.deepEqual(calls.slice(0, 3), ["/auth/v1/token", ...authCalls]);
});

test("Server-Timing covers authenticated reads and counts parsing and storage without labels from input", async t => {
  const { get } = setup(t);
  for (const path of ["/api/v1/auth/session", "/api/v1/drafts", "/api/v1/testing/environments"]) {
    const response = await get(path);
    assert.equal(response.status, 200);
    const timing = assertTiming(response);
    assert.ok(timing.auth > 0 && timing.membership > 0 && timing.total > 0);
    if (!path.endsWith("/session")) assert.ok(timing.db > 0);
  }
  const parse = withServerTiming(async () => {
    await timeStage("parse", async () => {
      await new Promise(resolve => setTimeout(resolve, 5));
      return JSON.parse('{"sample":"private"}');
    });
    const bytes = await timedSupabaseFetch(upstreamOrigin + "/storage/v1/object/secret-bucket/secret-name");
    return new Response(await bytes.text(), { headers: { "Cache-Control": "private, no-store" } });
  }, () => true);
  t.mock.method(globalThis, "fetch", async () => new Response("mock"));
  const timing = assertTiming(await parse(new Request(origin)));
  assert.ok(timing.parse > 0 && timing.storage > 0 && timing.total > 0);
  assert.equal(timing.auth, 0);
  assert.equal(timing.db, 0);
});
