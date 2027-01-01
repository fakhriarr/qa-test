import assert from "node:assert/strict";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";

// Optional module path reuses an existing PGlite install; never connects to a DB service.
const { PGlite } = createRequire(import.meta.url)(process.env.QA_BUG_HUNT_PGLITE_MODULE || "@electric-sql/pglite");
const directory = await mkdtemp(join(tmpdir(), "bug-hunt-postgres-"));
const [owner, other, inactive] = [randomUUID(), randomUUID(), randomUUID()];
const origin = "https://approved.example.com";
const brief = { environmentId: "staging", startUrl: origin + "/", prohibitions: ["Jangan submit."], instructions: "Data sintetis", focus: ["functional"] };
const target = { id: randomUUID(), kind: "page", parentId: null, label: "Landing", url: brief.startUrl, locator: null, source: "manual", selected: true };
const targets = JSON.stringify([target]);
const key = randomUUID(), token = "a".repeat(64), cap = "b".repeat(64);
const hash = value => createHash("sha256").update(value).digest("hex");
const as = (db, id, callback, capability, operation = "object.upload") => db.transaction(async tx => {
  await tx.exec(id ? "SET LOCAL ROLE authenticated" : "SET LOCAL ROLE anon");
  await tx.query("SELECT set_config('request.jwt.claim.sub',$1,true),set_config('request.headers',$2,true),set_config('request.operation',$3,true)",
    [id || "", JSON.stringify(typeof capability === "string" ? { "x-qa-storage-capability": capability } : capability ?? {}), operation]);
  return callback(tx);
});
const rpc = async (tx, sql, args = []) => (await tx.query(sql, args)).rows[0].value;
const write = (tx, dbBrief = brief, dbTargets = targets, id = null, revision = null) =>
  rpc(tx, "SELECT public.qa_bug_hunt_write_draft($1,$2,$3,$4) AS value", [id, revision, JSON.stringify(dbBrief), dbTargets]);
const start = (tx, id, revision, requestKey = key) => rpc(tx, "SELECT public.qa_bug_hunt_start($1,$2,$3) AS value", [id, revision, requestKey]);
const count = async (tx, table) => Number((await tx.query(`SELECT count(*) FROM public.${table}`)).rows[0].count);
let db;
try {
  db = await PGlite.create(directory);
  await db.exec(`
    CREATE ROLE anon NOLOGIN; CREATE ROLE authenticated NOLOGIN;
    CREATE SCHEMA auth; CREATE TABLE auth.users(id uuid PRIMARY KEY);
    CREATE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql STABLE
      AS 'SELECT nullif(current_setting(''request.jwt.claim.sub'',true),'''')::uuid';
    GRANT USAGE ON SCHEMA auth TO authenticated,anon;
    CREATE SCHEMA storage;
    CREATE TABLE storage.buckets(id text PRIMARY KEY,name text,public boolean,file_size_limit bigint,allowed_mime_types text[]);
    CREATE TABLE storage.objects(id uuid DEFAULT gen_random_uuid() PRIMARY KEY,bucket_id text REFERENCES storage.buckets(id),name text,metadata jsonb,version text,UNIQUE(bucket_id,name));
    ALTER TABLE storage.objects ENABLE ROW LEVEL SECURITY;
    ALTER TABLE storage.buckets ENABLE ROW LEVEL SECURITY;
    GRANT USAGE ON SCHEMA storage TO anon,authenticated;
    GRANT SELECT,INSERT,UPDATE,DELETE ON storage.objects TO anon,authenticated;
    GRANT SELECT ON storage.buckets TO anon,authenticated;
    CREATE FUNCTION storage.allow_only_operation(op text) RETURNS boolean LANGUAGE sql STABLE
      AS 'SELECT current_setting(''request.operation'',true)=op';
    CREATE FUNCTION storage.allow_any_operation(ops text[]) RETURNS boolean LANGUAGE sql STABLE
      AS 'SELECT current_setting(''request.operation'',true)=ANY(ops)';
    CREATE FUNCTION storage.foldername(name text) RETURNS text[] LANGUAGE sql IMMUTABLE
      AS 'SELECT (string_to_array(name,''/''))[1:array_length(string_to_array(name,''/''),1)-1]';
  `);
  const migrations = (await readdir(new URL("../supabase/migrations/", import.meta.url))).filter(f => /^(00[1-9]|01[0-8]|020|022|023|024)_.*\.sql$/.test(f)).sort();
  const legacyOwner = randomUUID(), legacyDraft = randomUUID(), legacySnapshot = randomUUID(), legacyRun = randomUUID();
  const legacyOptionsDraft = randomUUID(), legacyOptionsSnapshot = randomUUID(), legacyRunOptions = randomUUID();
  for (const file of migrations) {
    if (file.startsWith("018_")) {
      await db.query("INSERT INTO auth.users VALUES($1)", [legacyOwner]);
      await db.query("INSERT INTO public.qa_members VALUES($1,true)", [legacyOwner]);
      await db.query("INSERT INTO public.qa_bug_hunt_drafts(draft_id,owner_id,brief,targets) VALUES($1,$2,'{}','[]')", [legacyDraft, legacyOwner]);
      await db.query("INSERT INTO public.qa_bug_hunt_snapshots(snapshot_id,owner_id,draft_id,draft_revision,snapshot) VALUES($1,$2,$3,1,'{}')", [legacySnapshot, legacyOwner, legacyDraft]);
      await db.query("INSERT INTO public.qa_bug_hunt_runs(run_id,owner_id,snapshot_id,idempotency_key) VALUES($1,$2,$3,$4)", [legacyRun, legacyOwner, legacySnapshot, randomUUID()]);
      await db.query("INSERT INTO public.qa_bug_hunt_artifacts(owner_id,run_id,file_name,size_bytes,sha256) VALUES($1,$2,'Bug Report.xlsx',32,$3)", [legacyOwner, legacyRun, "1".repeat(64)]);
      // Written under policy v2 with the removed `options` key; migration 023 must strip it.
      const legacyOptionsBrief = { environmentId: "staging", startUrl: "https://staging-bo.jogjacodinghouse.com/", prohibitions: [], instructions: "", focus: ["functional"], options: { submitDummyData: true } };
      await db.query("INSERT INTO public.qa_bug_hunt_drafts(draft_id,owner_id,brief,targets) VALUES($1,$2,$3,'[]')", [legacyOptionsDraft, legacyOwner, JSON.stringify(legacyOptionsBrief)]);
      await db.query("INSERT INTO public.qa_bug_hunt_snapshots(snapshot_id,owner_id,draft_id,draft_revision,snapshot) VALUES($1,$2,$3,1,$4)", [legacyOptionsSnapshot, legacyOwner, legacyOptionsDraft, JSON.stringify({ snapshotId: legacyOptionsSnapshot, draftId: legacyOptionsDraft, revision: 1, createdAt: new Date().toISOString(), brief: legacyOptionsBrief, targets: [], policyVersion: "bug-hunt-policy-v2" })]);
      await db.query("INSERT INTO public.qa_bug_hunt_runs(run_id,owner_id,snapshot_id,idempotency_key) VALUES($1,$2,$3,$4)", [legacyRunOptions, legacyOwner, legacyOptionsSnapshot, randomUUID()]);
    }
    await db.exec(await readFile(new URL("../supabase/migrations/" + file, import.meta.url), "utf8"));
  }
  const legacy = (await db.query("SELECT * FROM public.qa_bug_hunt_artifacts WHERE run_id=$1", [legacyRun])).rows[0];
  assert.equal(legacy.sha256, "1".repeat(64)); assert.equal(legacy.ready_at, null);
  assert.equal(legacy.object_name, `${legacyOwner}/${legacyRun}/report.xlsx`);
  console.log("PASS migrations 001–018, 020, 022–024 on isolated embedded PostgreSQL; Storage catalog/operation functions simulated, actual migration RLS policies");
  for (const user of [owner, other, inactive]) {
    await db.query("INSERT INTO auth.users VALUES($1)", [user]);
    await db.query("INSERT INTO public.qa_members VALUES($1,$2)", [user, user !== inactive]);
  }
  await assert.rejects(as(db, inactive, write), { code: "PT403", message: "MEMBERSHIP_REQUIRED" });
  for (const environmentId of ["development", "staging", "production", "other"]) await as(db, owner, tx => write(tx, { ...brief, environmentId }));
  assert.equal(await count(db, "qa_bug_hunt_registry"), 0);
  for (const startUrl of ["https://127.0.0.1/", "https://10.0.0.1/", "https://user@example.com/", "https://localhost/", "https://app.internal/", "https://example.com/?token=x", "http://example.com/"]) {
    await assert.rejects(as(db, owner, tx => write(tx, { ...brief, startUrl })), { code: "PT422", message: "SCOPE_DENIED" });
  }
  await assert.rejects(as(db, owner, tx => write(tx, { ...brief, ownerId: other })), { code: "PT400" });
  await assert.rejects(as(db, owner, tx => write(tx, brief, JSON.stringify([{ ...target, url: "https://outside.example.com/" }]))), { code: "PT422" });
  const child = { ...target, id: randomUUID(), kind: "anchor", parentId: target.id, url: target.url + "#intro", selected: true };
  await assert.rejects(as(db, owner, tx => write(tx, brief, JSON.stringify([child]))), { code: "PT422", message: "INVALID_TARGETS" });
  const noParentSelected = await as(db, owner, tx => write(tx, brief, JSON.stringify([{ ...target, selected: false }, child])));
  await assert.rejects(as(db, owner, tx => start(tx, noParentSelected.draftId, 1, randomUUID())), { code: "PT422", message: "INVALID_TARGETS" });
  const draft = await as(db, owner, write);
  const scope = await as(db, owner, tx => rpc(tx, "SELECT public.qa_bug_hunt_scan_scope($1,1) value", [draft.draftId]));
  assert.deepEqual(scope, { revision: 1, origin, startUrl: brief.startUrl });
  const started = await as(db, owner, tx => start(tx, draft.draftId, 1));
  assert.equal(started.status, "scope_locked");
  assert.deepEqual(await as(db, owner, tx => start(tx, draft.draftId, 1)), { ...started, replay: true });
  await as(db, owner, tx => write(tx, { ...brief, instructions: "edited" }, targets, draft.draftId, 1));
  await assert.rejects(as(db, owner, tx => start(tx, draft.draftId, 2)), { code: "PT409", message: "IDEMPOTENCY_CONFLICT" });
  await assert.rejects(as(db, owner, tx => write(tx, brief, targets, draft.draftId, 1)), { code: "PT409", message: "REVISION_CONFLICT" });
  await assert.rejects(as(db, other, tx => start(tx, draft.draftId, 1)), { code: "PT404" });
  const originalCount = await count(db, "qa_bug_hunt_runs");
  await assert.rejects(as(db, owner, async tx => { await start(tx, draft.draftId, 2, randomUUID()); throw Error("rollback probe"); }), /rollback probe/);
  assert.equal(await count(db, "qa_bug_hunt_runs"), originalCount);
  await assert.rejects(db.exec("UPDATE public.qa_bug_hunt_snapshots SET snapshot=snapshot"), { code: "23514" });
  console.log("PASS open environments without registry, same-origin hierarchy, owner/membership, revisions, idempotency, rollback, immutable snapshots");

  const claim = (tx, retry = false, reconcile = false, runId = started.runId) => rpc(tx,
    "SELECT public.qa_bug_hunt_claim_dispatch($1,$2,$3,$4,$5) value", [runId, hash(token), hash(cap), retry, reconcile]);
  const outcome = (tx, attempt, value) => rpc(tx, "SELECT public.qa_bug_hunt_record_webhook_outcome($1,$2,$3,NULL,NULL) value", [started.runId, attempt, value]);
  await assert.rejects(as(db, other, claim), { code: "PT404" });
  const first = await as(db, owner, claim);
  await assert.rejects(as(db, owner, claim), { code: "PT409", message: "DISPATCH_IN_PROGRESS" });
  await as(db, owner, tx => outcome(tx, first.attemptId, "rejected"));
  await assert.rejects(as(db, owner, claim), { code: "PT409", message: "ACTION_NOT_ALLOWED" });
  const retry = await as(db, owner, tx => claim(tx, true));
  await as(db, owner, tx => outcome(tx, retry.attemptId, "unknown"));
  await assert.rejects(as(db, owner, tx => claim(tx, true)), { code: "PT409", message: "ACTION_NOT_ALLOWED" });
  const reconcile = await as(db, owner, tx => claim(tx, false, true));
  await db.query("UPDATE public.qa_bug_hunt_runs SET lease_expires_at=clock_timestamp()-interval '1 second' WHERE run_id=$1", [started.runId]);
  const recovered = await as(db, owner, tx => claim(tx, false, true));
  await assert.rejects(as(db, owner, tx => outcome(tx, reconcile.attemptId, "rejected")), { code: "PT409", message: "EVENT_CONFLICT" });
  const state = await as(db, owner, tx => outcome(tx, recovered.attemptId, "accepted"));
  assert.equal(state.status, "dispatched"); assert.equal((await as(db, owner, claim)).replay, true);

  const event = { schemaVersion: 2, eventId: randomUUID(), runId: started.runId, snapshotId: started.snapshotId, sequence: 1, status: "running" };
  const callback = (tx, e = event, t = token) => rpc(tx, "SELECT public.qa_apply_bug_hunt_callback($1,$2) value", [t, JSON.stringify(e)]);
  await assert.rejects(as(db, null, tx => callback(tx, event, "c".repeat(64))), { code: "PT401" });
  await assert.rejects(as(db, null, tx => callback(tx, { ...event, status: null })), { code: "PT400", message: "INVALID_CALLBACK" });
  const acceptedReconcile = await as(db, owner, tx => claim(tx, false, true));
  assert.equal(acceptedReconcile.replay, false);
  assert.equal((await as(db, null, callback)).status, "running");
  assert.equal((await as(db, owner, tx => outcome(tx, acceptedReconcile.attemptId, "rejected"))).deliveryStatus, "accepted");
  assert.equal((await as(db, null, callback)).replay, true);
  await assert.rejects(as(db, null, tx => callback(tx, { ...event, status: "failed", sequence: 2, error: { code: "x", message: "x" } })), { code: "PT409", message: "EVENT_CONFLICT" });
  const result = { ...event, eventId: randomUUID(), sequence: 2, status: "result_submitted", result: {
    targets: [{ targetId: target.id, status: "checked", reason: null }], needsConfirmation: [], nextRunSuggestions: [],
    verifiedBugCount: 0, verifiedBugs: [], summaryMessage: "Tidak ada bug terverifikasi pada cakupan yang diperiksa.",
  } };
  const invalid = structuredClone(result); invalid.result.targets[0].targetId = randomUUID();
  await assert.rejects(as(db, null, tx => callback(tx, invalid)), { code: "PT400" });
  assert.equal((await as(db, null, tx => callback(tx, result))).status, "report_pending");
  await assert.rejects(as(db, null, tx => callback(tx, { ...result, eventId: randomUUID() })), { code: "PT409", message: "TERMINAL_CONFLICT" });
  const late = await as(db, null, tx => callback(tx, { ...event, eventId: randomUUID() }));
  assert.equal(late.applied, false); assert.equal(late.status, "report_pending");
  console.log("PASS dispatch leases, retry/reconcile, stale outcomes, callback token, sequence and receipt conflicts, 0-bug result");

  const checksum = "d".repeat(64), mime = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";
  const reserve = (tx, sha = checksum) => rpc(tx, "SELECT public.qa_reserve_bug_hunt_artifact($1,'Bug Report.xlsx',1024,$2) value", [started.runId, sha]);
  const finish = tx => rpc(tx, "SELECT public.qa_finish_bug_hunt_artifact($1,$2) value", [started.runId, checksum]);
  await assert.rejects(as(db, null, reserve), { code: "PT401" });
  const reserved = await as(db, null, reserve, cap);
  assert.equal(reserved.replay, false);
  assert.equal((await as(db, null, reserve, cap)).replay, true);
  await assert.rejects(as(db, null, tx => reserve(tx, "e".repeat(64)), cap), { code: "PT409", message: "ARTIFACT_CONFLICT" });
  await assert.rejects(as(db, null, finish, cap), { code: "PT503", message: "ARTIFACT_STORAGE_UNAVAILABLE" });
  const objectName = `${owner}/${started.runId}/report.xlsx`;
  const insert = tx => tx.query("INSERT INTO storage.objects(bucket_id,name,metadata) VALUES('qa-bug-hunt-reports',$1,$2)", [objectName, JSON.stringify({ size: 1024, mimetype: mime })]);
  await assert.rejects(as(db, owner, insert), { code: "42501" });
  await assert.rejects(as(db, null, insert, "f".repeat(64)), { code: "42501" });
  // Deliberately broad policies must not bypass 018 restrictive fences.
  await db.exec("CREATE POLICY test_permissive_all ON storage.objects FOR ALL TO anon,authenticated USING(true) WITH CHECK(true)");
  await assert.rejects(as(db, null, insert, "f".repeat(64)), { code: "42501" });
  await as(db, null, insert, cap);
  await assert.rejects(as(db, null, insert, cap), { code: "23505" });
  const objects = tx => tx.query("SELECT name FROM storage.objects WHERE bucket_id='qa-bug-hunt-reports'");
  assert.equal((await as(db, owner, objects, null, "object.get_authenticated")).rows.length, 0);
  const completed = await as(db, null, finish, cap);
  assert.ok(completed.artifact.ready_at);
  assert.equal((await as(db, null, finish, cap)).replay, true);
  assert.equal((await as(db, null, reserve, cap)).replay, true);
  assert.equal((await as(db, owner, objects, null, "object.get_authenticated")).rows.length, 1);
  assert.equal((await as(db, other, objects, null, "object.get_authenticated")).rows.length, 0);
  assert.equal((await as(db, inactive, objects, null, "object.get_authenticated")).rows.length, 0);
  assert.equal((await as(db, null, objects, cap, "object.get_authenticated")).rows.length, 1);
  assert.equal((await as(db, null, objects, cap, "object.list")).rows.length, 0);
  for (const sql of ["UPDATE storage.objects SET metadata=metadata RETURNING *", "DELETE FROM storage.objects RETURNING *"]) {
    assert.equal((await as(db, null, tx => tx.query(sql), cap)).rows.length, 0);
  }
  await assert.rejects(db.query("UPDATE public.qa_bug_hunt_artifacts SET ready_at=clock_timestamp() WHERE run_id=$1", [started.runId]), { code: "23514" });
  for (const table of ["qa_bug_hunt_drafts", "qa_bug_hunt_snapshots", "qa_bug_hunt_runs", "qa_bug_hunt_artifacts", "qa_bug_hunt_dispatch_attempts", "qa_bug_hunt_callback_receipts"]) {
    assert.ok(await as(db, owner, tx => count(tx, table)) > 0);
    assert.equal(await as(db, other, tx => count(tx, table)), 0);
    assert.equal(await as(db, inactive, tx => count(tx, table)), 0);
  }
  await assert.rejects(as(db, owner, tx => count(tx, "qa_bug_hunt_artifact_caps")), { code: "42501" });
  await assert.rejects(as(db, null, tx => count(tx, "qa_bug_hunt_runs")), { code: "42501" });
  console.log("PASS Storage reserve/partial failure/identical retry/conflict/finish, owner ready-only reads, cross-bucket restrictive fences, no overwrite/delete/list");
  await db.close(); db = await PGlite.create(directory);
  const persisted = await as(db, owner, tx => tx.query("SELECT status,result FROM public.qa_bug_hunt_runs WHERE run_id=$1", [started.runId]));
  assert.equal(persisted.rows[0].status, "ready"); assert.equal(persisted.rows[0].result.verifiedBugCount, 0);
  assert.deepEqual(await as(db, owner, tx => start(tx, draft.draftId, 1)), { ...started, status: "ready", replay: true });
  console.log("PASS disk reopen keeps snapshot, ready run, result and immutable artifact; no live service contacted");

  // ---- Migration 023: policy v3 (no origin registry, dummy submit by default off production) ----
  const seedOrigin = "https://staging-bo.jogjacodinghouse.com";
  const bo = { ...brief, startUrl: seedOrigin + "/" };
  const boTargets = JSON.stringify([{ ...target, id: randomUUID(), url: bo.startUrl }]);
  const sixFocus = ["functional", "visual", "content", "validation", "data_consistency", "passive_security"];
  const origins = () => db.query("SELECT origin,environment,active,revoked_at FROM public.qa_bug_hunt_trusted_origins ORDER BY origin");

  // 1. the deprecated 022 table is kept for audit but stays closed to clients
  const seeded = (await origins()).rows;
  assert.equal(seeded.length, 1); assert.equal(seeded[0].origin, seedOrigin); assert.equal(seeded[0].active, true);
  for (const id of [owner, null]) {
    for (const sql of ["SELECT * FROM public.qa_bug_hunt_trusted_origins",
      "UPDATE public.qa_bug_hunt_trusted_origins SET active=false", "DELETE FROM public.qa_bug_hunt_trusted_origins"]) {
      await assert.rejects(as(db, id, tx => tx.query(sql)), { code: "42501" }, `${id ? "authenticated" : "anon"}: ${sql}`);
    }
  }

  // 2. one-time cleanup: v2 `brief.options` is gone from drafts and snapshots
  const cleanedDraft = (await db.query("SELECT brief FROM public.qa_bug_hunt_drafts WHERE draft_id=$1", [legacyOptionsDraft])).rows[0].brief;
  const cleanedSnapshot = (await db.query("SELECT snapshot FROM public.qa_bug_hunt_snapshots WHERE snapshot_id=$1", [legacyOptionsSnapshot])).rows[0].snapshot;
  assert.equal("options" in cleanedDraft, false, "draft options stripped");
  assert.equal("options" in cleanedSnapshot.brief, false, "snapshot brief options stripped");
  assert.equal(cleanedSnapshot.policyVersion, "bug-hunt-policy-v2");
  assert.equal(cleanedDraft.focus[0], "functional", "other brief fields untouched");
  await assert.rejects(db.exec("UPDATE public.qa_bug_hunt_snapshots SET snapshot=snapshot"), { code: "23514" }, "snapshot immutability restored");

  // 3. validate_scope: six focus values, no `options` key
  for (const focus of [sixFocus, ["passive_security"], ["validation", "data_consistency"], ["functional", "visual", "content"]]) {
    await as(db, owner, tx => write(tx, { ...bo, focus }, boTargets));
  }
  for (const focus of [[...sixFocus, "functional"], ["performance"], ["functional", "functional"], "functional"]) {
    await assert.rejects(as(db, owner, tx => write(tx, { ...bo, focus }, boTargets)), { code: "PT400", message: "INVALID_REQUEST" }, JSON.stringify(focus));
  }
  for (const legacy of [{ submitDummyData: true }, { submitDummyData: false }]) {
    await assert.rejects(as(db, owner, tx => write(tx, { ...bo, options: legacy }, boTargets)), { code: "PT400", message: "INVALID_REQUEST" }, JSON.stringify(legacy));
  }
  await as(db, owner, tx => write(tx, bo, boTargets));
  await assert.rejects(as(db, owner, tx => write(tx, { ...bo, other: 1 }, boTargets)), { code: "PT400" });

  // 4. start: every environment and origin starts; snapshot is v3 and records {mode, origin}
  const snapshotOf = id => db.query("SELECT snapshot FROM public.qa_bug_hunt_snapshots WHERE snapshot_id=$1", [id]).then(r => r.rows[0].snapshot);
  const startFor = async (briefValue, targetValue = boTargets, requestKey = randomUUID()) => {
    const d = await as(db, owner, tx => write(tx, briefValue, targetValue));
    return { draft: d, key: requestKey, result: await as(db, owner, tx => start(tx, d.draftId, d.revision, requestKey)) };
  };
  const envRuns = {};
  for (const [name, startUrl, environmentId, mode] of [
    ["development", seedOrigin + "/", "development", "dummy_submit"],
    ["staging", seedOrigin + "/", "staging", "dummy_submit"],
    ["other", "https://unregistered.example.com/", "other", "dummy_submit"],
    ["production", seedOrigin + "/", "production", "readonly"]]) {
    const run = await startFor({ ...bo, startUrl, environmentId, focus: sixFocus }, JSON.stringify([{ ...target, id: randomUUID(), url: startUrl }]));
    const snapshot = await snapshotOf(run.result.snapshotId);
    assert.equal(snapshot.policyVersion, "bug-hunt-policy-v3", name);
    assert.equal(snapshot.authorization.mode, mode, name);
    assert.equal(snapshot.authorization.origin, new URL(startUrl).origin, name);
    assert.equal("originCheck" in snapshot.authorization, false, name + ": no registry record");
    assert.equal("options" in snapshot.brief, false, name + ": no options key");
    envRuns[name] = { run, startUrl };
  }
  const countsBefore = [await count(db, "qa_bug_hunt_snapshots"), await count(db, "qa_bug_hunt_runs")];
  const boRun = await startFor(bo);
  assert.equal((await snapshotOf(boRun.result.snapshotId)).policyVersion, "bug-hunt-policy-v3");
  assert.equal((await snapshotOf(boRun.result.snapshotId)).brief.options, undefined, "no default is injected into the brief");
  assert.deepEqual([await count(db, "qa_bug_hunt_snapshots"), await count(db, "qa_bug_hunt_runs")], [countsBefore[0] + 1, countsBefore[1] + 1]);

  // 5. run_authorization matrix: non-production v3 -> dummy_submit; production/legacy -> readonly
  for (const [snapshot, mode] of [
    [{ policyVersion: "bug-hunt-policy-v3", brief: bo }, "dummy_submit"],
    [{ policyVersion: "bug-hunt-policy-v3", brief: { ...bo, environmentId: "development" } }, "dummy_submit"],
    [{ policyVersion: "bug-hunt-policy-v3", brief: { ...bo, environmentId: "other", startUrl: origin + "/" } }, "dummy_submit"],
    [{ policyVersion: "bug-hunt-policy-v3", brief: { ...bo, environmentId: "production" } }, "readonly"],
    [{ policyVersion: "bug-hunt-policy-v2", brief: bo }, "readonly"],
    [{ policyVersion: "open-readonly-v1", brief: bo }, "readonly"],
    [{}, "readonly"]]) {
    const value = (await db.query("SELECT public.qa_bug_hunt_run_authorization($1::jsonb) value", [JSON.stringify(snapshot)])).rows[0].value;
    assert.equal(value.mode, mode, JSON.stringify(snapshot));
  }
  await assert.rejects(as(db, owner, tx => tx.query("SELECT public.qa_bug_hunt_run_authorization('{}'::jsonb)")), { code: "42501" });

  // 6. claim_dispatch: mode comes from the snapshot, never refused for an origin
  const claimFor = (runId, retry = false, reconcile = false) => as(db, owner, tx => claim(tx, retry, reconcile, runId));
  const outcomeFor = (runId, attempt, value) => as(db, owner, tx => rpc(tx, "SELECT public.qa_bug_hunt_record_webhook_outcome($1,$2,$3,NULL,NULL) value", [runId, attempt, value]));
  for (const [name, { run, startUrl }, mode] of [["development", envRuns.development, "dummy_submit"], ["staging", envRuns.staging, "dummy_submit"],
    ["other", envRuns.other, "dummy_submit"], ["production", envRuns.production, "readonly"]]) {
    const first = await claimFor(run.result.runId);
    assert.equal(first.authorization.mode, mode, name);
    assert.equal(first.authorization.origin, new URL(startUrl).origin, name);
    assert.deepEqual(Object.keys(first.authorization).sort(), ["mode", "origin"], name);
    await outcomeFor(run.result.runId, first.attemptId, "rejected");
    const retried = await claimFor(run.result.runId, true);
    assert.equal(retried.authorization.mode, mode, name + " retry");
    await outcomeFor(run.result.runId, retried.attemptId, "accepted");
    assert.equal((await claimFor(run.result.runId)).replay, true, name + ": accepted run replays");
  }

  // 7. legacy snapshots are read-only, never errors, never upgraded
  const legacyClaim = await as(db, legacyOwner, tx => claim(tx, false, false, legacyRun));
  assert.equal(legacyClaim.authorization.mode, "readonly");
  assert.deepEqual(Object.keys(legacyClaim.authorization).sort(), ["mode", "origin"]);
  const strippedClaim = await as(db, legacyOwner, tx => claim(tx, false, false, legacyRunOptions));
  assert.equal(strippedClaim.authorization.mode, "readonly", "v2 snapshot with stripped options is still readonly");
  console.log("PASS 023: deprecated origin table closed, options stripped from old rows and rejected on new briefs,");
  console.log("     start/claim matrix development/staging/other -> dummy_submit and production/legacy -> readonly,");
  console.log("     no origin refusal, no permission fields beyond {mode, origin}, replay unchanged");

  const publicId = () => randomBytes(32).toString("base64url");
  const readCap = "c".repeat(64), deleteCap = "f".repeat(64);
  const deleteHeaders = { "x-qa-proof-delete-run": started.runId, "x-qa-proof-delete-capability": deleteCap };
  const machineHeaders = id => ({ "x-qa-proof-id": id, "x-qa-storage-capability": cap });
  const readHeaders = id => ({ "x-qa-proof-id": id, "x-qa-proof-read-capability": readCap });
  const reserveProof = (bug, id = publicId(), sha = checksum, machineKey = cap) => as(db, null, tx => rpc(tx,
    "SELECT public.qa_bug_hunt_reserve_proof($1,$2,$3,'image/png',1024,$4,$5,$6) value",
    [started.runId, bug, id, sha, hash(readCap), hash(deleteCap)]), machineKey);
  const claimProof = (bug, id) => as(db, null, tx => rpc(tx,
    "SELECT public.qa_bug_hunt_claim_proof_upload($1,$2,$3,$4) value", [started.runId, bug, id, checksum]), cap);
  const finishProof = (bug, id) => as(db, null, tx => rpc(tx,
    "SELECT public.qa_bug_hunt_finish_proof($1,$2,$3,$4) value", [started.runId, bug, id, checksum]), cap);
  const resolveProof = (id, headers) => as(db, null, tx => rpc(tx,
    "SELECT public.qa_bug_hunt_resolve_proof($1) value", [id]), headers);
  const listProofs = id => as(db, id, tx => rpc(tx, "SELECT public.qa_bug_hunt_list_proofs($1) value", [started.runId]));
  const beginDelete = (actor, id, headers = deleteHeaders) => as(db, actor, tx => rpc(tx,
    "SELECT public.qa_bug_hunt_begin_proof_delete($1,$2) value", [started.runId, id]), headers);
  const finishDelete = (actor, ids) => as(db, actor, tx => rpc(tx,
    "SELECT public.qa_bug_hunt_finish_proof_delete($1,$2) value", [started.runId, ids]), deleteHeaders);
  const putProof = (tx, name) => tx.query(
    "INSERT INTO storage.objects(bucket_id,name,metadata,version) VALUES('qa-bug-hunt-proofs',$1,$2,'test-version')",
    [name, JSON.stringify({ size: 1024, mimetype: "image/png" })]);
  const selectProofs = tx => tx.query("SELECT name FROM storage.objects WHERE bucket_id='qa-bug-hunt-proofs'");
  const removeProof = (actor, name) => as(db, actor, tx => tx.query(
    "DELETE FROM storage.objects WHERE bucket_id='qa-bug-hunt-proofs' AND name=$1 RETURNING name",
    [name]), deleteHeaders, "object.delete_many");
  await db.exec("CREATE POLICY test_permissive_bucket ON storage.buckets FOR SELECT TO anon,authenticated USING(true)");
  for (const actor of [null, owner]) {
    assert.equal((await as(db, actor, tx => tx.query("SELECT id FROM storage.buckets WHERE id='qa-bug-hunt-proofs'"))).rows.length, 0);
    await assert.rejects(as(db, actor, tx => count(tx, "qa_bug_hunt_proof_public_ids")), { code: "42501" });
  }
  assert.deepEqual(await listProofs(owner), []);
  await assert.rejects(listProofs(other), { code: "PT404" });
  await assert.rejects(listProofs(inactive), { code: "PT404" });
  await assert.rejects(reserveProof("BH-001", publicId(), checksum, token), { code: "PT401" });
  const a = await reserveProof("BH-001");
  assert.deepEqual(await reserveProof("BH-001"), a);
  await assert.rejects(reserveProof("BH-001", publicId(), "e".repeat(64)), { code: "PT409", message: "PROOF_CONFLICT" });
  await assert.rejects(reserveProof("BH-002", a.publicId), { code: "PT409", message: "PROOF_ID_COLLISION" });
  assert.equal((await listProofs(owner))[0].state, "pending");
  assert.equal(await resolveProof(a.publicId, readHeaders(a.publicId)), null);
  assert.equal(await claimProof("BH-001", a.publicId), true);
  await assert.rejects(finishProof("BH-001", a.publicId), { code: "PT503" });
  await assert.rejects(as(db, null, tx => putProof(tx, a.objectName), machineHeaders(publicId())), { code: "42501" });
  await as(db, null, tx => putProof(tx, a.objectName), machineHeaders(a.publicId));
  assert.equal((await as(db, null, selectProofs, machineHeaders(a.publicId), "object.get_authenticated")).rows.length, 1);
  assert.equal((await finishProof("BH-001", a.publicId)).replay, false);
  assert.equal((await finishProof("BH-001", a.publicId)).replay, true);
  assert.equal((await listProofs(owner))[0].state, "ready");
  assert.equal(await resolveProof(a.publicId, {}), null);
  assert.equal(await resolveProof(a.publicId, readHeaders(publicId())), null);
  assert.equal((await resolveProof(a.publicId, readHeaders(a.publicId))).objectName, a.objectName);
  for (const op of ["object.get_authenticated","object.get_authenticated_info","object.head_authenticated_info","object.info_authenticated"]) {
    assert.equal((await as(db, null, selectProofs, readHeaders(a.publicId), op)).rows.length, 1);
  }
  for (const op of ["object.list","object.get_public","object.sign","object.copy","object.move","render.image_authenticated"]) {
    assert.equal((await as(db, null, selectProofs, readHeaders(a.publicId), op)).rows.length, 0);
  }
  await assert.rejects(as(db, owner, tx => tx.query("SELECT read_cap_hash FROM public.qa_bug_hunt_proofs")), { code: "42501" });
  await assert.rejects(as(db, null, tx => count(tx, "qa_bug_hunt_proofs")), { code: "42501" });
  await assert.rejects(as(db, null, tx => putProof(tx, a.objectName), machineHeaders(a.publicId)), { code: "23514" });
  await assert.rejects(beginDelete(other, a.publicId), { code: "PT404" });
  await assert.rejects(beginDelete(owner, a.publicId, {}), { code: "PT503" });
  assert.equal((await removeProof(owner, a.objectName)).rowCount, 0);
  assert.equal((await beginDelete(owner, a.publicId))[0].hadObject, true);
  assert.equal((await listProofs(owner))[0].state, "deleting");
  assert.equal(await resolveProof(a.publicId, readHeaders(a.publicId)), null);
  await assert.rejects(reserveProof("BH-001"), { code: "PT409", message: "PROOF_DELETING" });
  assert.deepEqual(await finishDelete(owner, [a.publicId]), []);
  assert.equal((await removeProof(other, a.objectName)).rowCount, 0);
  assert.equal((await removeProof(owner, a.objectName)).rowCount, 1);
  assert.deepEqual(await finishDelete(owner, [a.publicId]), [a.publicId]);
  await assert.rejects(reserveProof("BH-001", a.publicId), { code: "PT409", message: "PROOF_ID_COLLISION" });
  const again = await reserveProof("BH-001");
  assert.notEqual(again.objectName, a.objectName);
  assert.equal(await resolveProof(a.publicId, readHeaders(a.publicId)), null);

  // The writer reached Storage only after delete intent. Simulate the privileged final write.
  assert.equal((await beginDelete(owner, again.publicId))[0].hadObject, false);
  await assert.rejects(putProof(db, again.objectName), { code: "23514" });
  assert.deepEqual(await finishDelete(owner, [again.publicId]), [again.publicId]);
  await assert.rejects(putProof(db, again.objectName), { code: "23514" });
  await db.exec("ALTER TABLE storage.objects DISABLE TRIGGER qa_bug_hunt_proof_finalize_guard");
  const pendingWrite = await reserveProof("BH-managed");
  await assert.rejects(as(db, null, tx => putProof(tx, pendingWrite.objectName), machineHeaders(pendingWrite.publicId)), { code: "42501" });
  assert.equal(await claimProof("BH-managed", pendingWrite.publicId), true);
  assert.equal(await claimProof("BH-managed", pendingWrite.publicId), false);
  assert.equal((await beginDelete(owner, pendingWrite.publicId))[0].hadObject, true);
  assert.equal((await removeProof(owner, pendingWrite.objectName)).rowCount, 0);
  await putProof(db, pendingWrite.objectName);
  assert.equal((await removeProof(owner, pendingWrite.objectName)).rowCount, 1);
  assert.deepEqual(await finishDelete(owner, [pendingWrite.publicId]), [pendingWrite.publicId]);
  await db.exec("ALTER TABLE storage.objects ENABLE TRIGGER qa_bug_hunt_proof_finalize_guard");

  for (let index = 0; index < 499; index++) await reserveProof("Limit-" + index);
  // PGlite serializes its transactions. This checks the last-slot outcomes under contention
  // on this harness. Production concurrency also relies on the run row lock in PostgreSQL.
  const finalSlot = await Promise.allSettled([reserveProof("Last-A"), reserveProof("Last-B")]);
  assert.equal(finalSlot.filter(result => result.status === "fulfilled").length, 1);
  assert.equal(finalSlot.find(result => result.status === "rejected").reason.message, "PROOF_LIMIT_REACHED");
  assert.equal((await listProofs(owner)).length, 500);
  assert.equal((await as(db, owner, tx => rpc(tx, "SELECT status value FROM public.qa_bug_hunt_runs WHERE run_id=$1", [started.runId]))), "ready");
  console.log("PASS 024: owner isolation, Storage operation fences, publish/replay, old-ID retirement, delete/write ordering, triggerless single-writer guard, 500 slots");
} finally {
  if (db) await db.close();
  await rm(directory, { recursive: true, force: true });
}
