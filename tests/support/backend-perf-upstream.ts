import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

export const perfOwnerId = "22222222-2222-4222-8222-222222222222";
const otherId = "33333333-3333-4333-8333-333333333333";
const inactiveId = "44444444-4444-4444-8444-444444444444";
export const perfRunId = "11111111-1111-4111-8111-111111111112";
export const olderRunId = "11111111-1111-4111-8111-111111111111";
export const perfTime = "2026-12-30T00:00:00.000Z";
export const perfUser = { id: perfOwnerId, email: "perf-fixture@example.test" };
export const perfOverview = "/api/v1/overview/bootstrap";
export const perfTesting = "/api/v1/testing/bootstrap";
export const perfRuns = "/api/v1/bug-hunts/runs";
export const perfRunBootstrap = `${perfRuns}/${perfRunId}/bootstrap`;

const snapshotBrief = {
  startUrl: "https://target.example.test/",
  environmentId: "staging",
  focus: ["functional"], instructions: "private example instructions", prohibitions: [],
};
const targets = [{ kind: "page", label: "Example", url: "https://target.example.test/" }];

export const perfSummary = {
  runId: perfRunId, status: "ready", createdAt: perfTime, updatedAt: perfTime,
  startUrl: snapshotBrief.startUrl, environmentId: snapshotBrief.environmentId, targetCount: targets.length,
  policyVersion: "bug-hunt-policy-v3",
};

export function assertTiming(response: Response) {
  const values = response.headers.get("server-timing")?.split(", ") ?? [];
  assert.deepEqual(values.map(value => value.split(";")[0]), ["auth", "membership", "db", "storage", "parse", "total"]);
  for (const value of values) assert.match(value, /^[a-z]+;dur=\d+\.\d{2}$/);
  assert.match(response.headers.get("cache-control") ?? "", /^private, no-store$/);
  return Object.fromEntries(values.map(value => {
    const [stage, duration] = value.split(";dur=");
    return [stage, Number(duration)];
  })) as Record<string, number>;
}

export function perfUpstream(origin: string) {
  const calls: string[] = [];
  let feedError: string | null = null;
  let parallel: { expected: Set<string>; started: Set<string>; wait: Promise<boolean>; release: () => void } | undefined;

  function expectParallel(...paths: string[]) {
    let release!: () => void;
    const wait = new Promise<boolean>(resolve => {
      const timeout = setTimeout(() => resolve(false), 2500);
      release = () => { clearTimeout(timeout); resolve(true); };
    });
    parallel = { expected: new Set(paths), started: new Set(), wait, release };
  }

  function user(actor: string) {
    if (actor === "other") return { id: otherId, email: "other@example.test" };
    if (actor === "inactive") return { id: inactiveId, email: null };
    return perfUser;
  }

  function session(actor = "owner") {
    return {
      access_token: "perf-" + actor, refresh_token: "perf-refresh",
      expires_at: Math.floor(Date.now() / 1000) + (actor === "expired" ? -120 : 3600),
      expires_in: 3600, token_type: "bearer", user: user(actor),
    };
  }

  function cookie(actor = "owner") {
    const project = new URL(origin).hostname.split(".")[0];
    return `sb-${project}-auth-token=base64-` + Buffer.from(JSON.stringify(session(actor))).toString("base64url");
  }

  async function fetchUpstream(request: Request) {
    const url = new URL(request.url), path = url.pathname;
    const actor = request.headers.get("authorization")?.match(/^Bearer perf-(owner|other|inactive|refreshed|expired)$/)?.[1];
    calls.push(path);
    if (path === "/auth/v1/token") {
      assert.equal(url.searchParams.get("grant_type"), "refresh_token");
      assert.deepEqual(await request.json(), { refresh_token: "perf-refresh" });
      return Response.json(session("refreshed"));
    }
    assert.ok(actor, "Supabase data requires the authenticated session");
    if (path === "/auth/v1/user") return Response.json(user(actor));
    if (path === "/rest/v1/qa_members") {
      assert.equal(url.searchParams.get("user_id"), "eq." + user(actor).id);
      return Response.json([{ active: actor !== "inactive" }]);
    }
    assert.notEqual(actor, "inactive", "Inactive members must stop before queries");

    const batch = parallel;
    if (batch?.expected.has(path)) {
      batch.started.add(path);
      if (batch.started.size === batch.expected.size) batch.release();
      assert.equal(await batch.wait, true, "Data queries must start together");
    }
    if (path === feedError) return Response.json({ code: "XX000", message: "Synthetic query failure" }, { status: 500 });

    if (path === "/rest/v1/qa_bug_hunt_runs") {
      assert.equal(url.searchParams.get("owner_id"), "eq." + user(actor).id);
      const selection = url.searchParams.get("select")!;
      const summary = selection.includes("start_url:snapshot");
      if (summary) {
        assert.doesNotMatch(selection, /\bresult\b|snapshot,|artifact|verifiedBugs/);
        assert.equal(selection, "run_id,status,created_at,updated_at,snapshot:qa_bug_hunt_snapshots!inner(start_url:snapshot->brief->>startUrl,environment_id:snapshot->brief->>environmentId,policy_version:snapshot->>policyVersion,targets:snapshot->targets)");
      } else {
        assert.match(selection, /\bresult\b/);
      }
      const selectedId = url.searchParams.get("run_id");
      if (!selectedId) assert.equal(url.searchParams.get("order"), "created_at.desc,run_id.desc");
      const cursor = url.searchParams.get("or");
      if (cursor) assert.equal(cursor, `(created_at.lt.${perfTime},and(created_at.eq.${perfTime},run_id.lt.${perfRunId}))`);
      const ids = actor === "other" ? [] : cursor ? [olderRunId] : [perfRunId, olderRunId];
      const result = ids.filter(id => !selectedId || selectedId === "eq." + id).map((id, index) => {
        const base = { run_id: id, status: "ready", created_at: perfTime, updated_at: perfTime };
        if (summary) {
          const snapshot = { start_url: snapshotBrief.startUrl, environment_id: snapshotBrief.environmentId,
            policy_version: perfSummary.policyVersion, targets };
          return { ...base, snapshot: index === 0 ? [snapshot] : snapshot };
        }
        return { ...base, delivery_status: "accepted", result: { verifiedBugs: [{ title: "detailed finding" }] },
          last_error: null, version: 1, artifact: null,
          snapshot: { snapshot: { brief: snapshotBrief, targets, policyVersion: perfSummary.policyVersion }, sha256: "a".repeat(64) },
        };
      });
      return Response.json(result.slice(0, Number(url.searchParams.get("limit") ?? 50)));
    }
    if (path === "/rest/v1/rpc/qa_bug_hunt_list_proofs") {
      const { p_run_id } = await request.json();
      if (actor === "other" || p_run_id !== perfRunId) {
        return Response.json({ code: "PT404", message: "NOT_FOUND" }, { status: 404 });
      }
      return Response.json([]);
    }
    if (path === "/rest/v1/qa_request_drafts") {
      assert.equal(url.searchParams.get("job_id"), "is.null");
      return Response.json([{ draft_id: perfRunId, revision: 1, data: { targetUrl: snapshotBrief.startUrl }, job_id: null, updated_at: perfTime }]);
    }
    assert.ok([
      "/rest/v1/qa_jobs", "/rest/v1/qa_test_runs", "/rest/v1/qa_test_environments",
      "/rest/v1/qa_bug_report_drafts", "/rest/v1/qa_artifacts", "/rest/v1/qa_artifact_versions",
    ].includes(path), "Unexpected upstream path: " + path);
    return Response.json([]);
  }
  return { calls, expectParallel, fetchUpstream, cookie, failFeed: (path: string) => { feedError = path; } };
}

export async function assertPerfRoutesConfig() {
  const config = JSON.parse(await readFile(new URL("../../vercel.json", import.meta.url), "utf8"));
  assert.deepEqual(config.regions, ["icn1"]);
}
