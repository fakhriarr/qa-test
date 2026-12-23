import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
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
    [id || "", JSON.stringify(capability ? { "x-qa-storage-capability": capability } : {}), operation]);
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
    CREATE TABLE storage.objects(id uuid DEFAULT gen_random_uuid() PRIMARY KEY,bucket_id text REFERENCES storage.buckets(id),name text,metadata jsonb,UNIQUE(bucket_id,name));
    ALTER TABLE storage.objects ENABLE ROW LEVEL SECURITY;
    GRANT USAGE ON SCHEMA storage TO anon,authenticated;
    GRANT SELECT,INSERT,UPDATE,DELETE ON storage.objects TO anon,authenticated;
    CREATE FUNCTION storage.allow_only_operation(op text) RETURNS boolean LANGUAGE sql STABLE
      AS 'SELECT current_setting(''request.operation'',true)=op';
    CREATE FUNCTION storage.allow_any_operation(ops text[]) RETURNS boolean LANGUAGE sql STABLE
      AS 'SELECT current_setting(''request.operation'',true)=ANY(ops)';
    CREATE FUNCTION storage.foldername(name text) RETURNS text[] LANGUAGE sql IMMUTABLE
      AS 'SELECT (string_to_array(name,''/''))[1:array_length(string_to_array(name,''/''),1)-1]';
  `);
  const migrations = (await readdir(new URL("../supabase/migrations/", import.meta.url))).filter(f => /^(00[1-9]|01[0-8]|022)_.*\.sql$/.test(f)).sort();
  const legacyOwner = randomUUID(), legacyDraft = randomUUID(), legacySnapshot = randomUUID(), legacyRun = randomUUID();
  for (const file of migrations) {
    if (file.startsWith("018_")) {
      await db.query("INSERT INTO auth.users VALUES($1)", [legacyOwner]);
      await db.query("INSERT INTO public.qa_members VALUES($1,true)", [legacyOwner]);
      await db.query("INSERT INTO public.qa_bug_hunt_drafts(draft_id,owner_id,brief,targets) VALUES($1,$2,'{}','[]')", [legacyDraft, legacyOwner]);
      await db.query("INSERT INTO public.qa_bug_hunt_snapshots(snapshot_id,owner_id,draft_id,draft_revision,snapshot) VALUES($1,$2,$3,1,'{}')", [legacySnapshot, legacyOwner, legacyDraft]);
      await db.query("INSERT INTO public.qa_bug_hunt_runs(run_id,owner_id,snapshot_id,idempotency_key) VALUES($1,$2,$3,$4)", [legacyRun, legacyOwner, legacySnapshot, randomUUID()]);
      await db.query("INSERT INTO public.qa_bug_hunt_artifacts(owner_id,run_id,file_name,size_bytes,sha256) VALUES($1,$2,'Bug Report.xlsx',32,$3)", [legacyOwner, legacyRun, "1".repeat(64)]);
    }
    await db.exec(await readFile(new URL("../supabase/migrations/" + file, import.meta.url), "utf8"));
  }
  const legacy = (await db.query("SELECT * FROM public.qa_bug_hunt_artifacts WHERE run_id=$1", [legacyRun])).rows[0];
  assert.equal(legacy.sha256, "1".repeat(64)); assert.equal(legacy.ready_at, null);
  assert.equal(legacy.object_name, `${legacyOwner}/${legacyRun}/report.xlsx`);
  console.log("PASS migrations 001–018 + 022 on isolated embedded PostgreSQL; Storage catalog/operation functions simulated, actual migration RLS policies");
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

  // ---- Migration 022: trusted origins, six focus values, options.submitDummyData, run authorization ----
  const seedOrigin = "https://staging-bo.jogjacodinghouse.com";
  const bo = { ...brief, startUrl: seedOrigin + "/" };
  const boTargets = JSON.stringify([{ ...target, id: randomUUID(), url: bo.startUrl }]);
  const dummyOn = { submitDummyData: true };
  const sixFocus = ["functional", "visual", "content", "validation", "data_consistency", "passive_security"];
  const origins = () => db.query("SELECT origin,environment,active,revoked_at FROM public.qa_bug_hunt_trusted_origins ORDER BY origin");
  const setTrust = async active => db.query(active
    ? "UPDATE public.qa_bug_hunt_trusted_origins SET active=true,revoked_at=NULL WHERE origin=$1"
    : "UPDATE public.qa_bug_hunt_trusted_origins SET active=false,revoked_at=clock_timestamp() WHERE origin=$1", [seedOrigin]);

  // 1. seed + RLS/GRANT + CHECK + immutability
  const seeded = (await origins()).rows;
  assert.equal(seeded.length, 1); assert.equal(seeded[0].origin, seedOrigin); assert.equal(seeded[0].environment, "staging"); assert.equal(seeded[0].active, true);
  for (const id of [owner, null]) {
    for (const sql of ["SELECT * FROM public.qa_bug_hunt_trusted_origins",
      `INSERT INTO public.qa_bug_hunt_trusted_origins(origin) VALUES('https://evil.example.com')`,
      "UPDATE public.qa_bug_hunt_trusted_origins SET active=false", "DELETE FROM public.qa_bug_hunt_trusted_origins"]) {
      await assert.rejects(as(db, id, tx => tx.query(sql)), { code: "42501" }, `${id ? "authenticated" : "anon"}: ${sql}`);
    }
  }
  for (const bad of ["https://*.x.com", "https://x.com:8443", "https://x.com/path", "http://x.com", "https://x", "https://X.com", "https://x.com/"]) {
    await assert.rejects(db.query("INSERT INTO public.qa_bug_hunt_trusted_origins(origin) VALUES($1)", [bad]), { code: "23514" }, bad);
  }
  await assert.rejects(db.query("UPDATE public.qa_bug_hunt_trusted_origins SET active=false WHERE origin=$1", [seedOrigin]), { code: "23514" });
  await assert.rejects(db.query("UPDATE public.qa_bug_hunt_trusted_origins SET origin='https://other.example.com'"), { code: "23514" });
  await assert.rejects(db.query("DELETE FROM public.qa_bug_hunt_trusted_origins"), { code: "23514" });
  for (const fn of ["qa_bug_hunt_run_authorization('{}'::jsonb)", "qa_bug_hunt_origin_of('https://x.com/')"]) {
    await assert.rejects(as(db, owner, tx => tx.query(`SELECT public.${fn}`)), { code: "42501" }, fn);
  }
  assert.equal((await origins()).rows.length, 1);

  // 2. preflight RPC
  const status = (tx, url) => rpc(tx, "SELECT public.qa_bug_hunt_origin_status($1) value", [url]);
  await assert.rejects(as(db, null, tx => status(tx, bo.startUrl)), { code: "42501" });
  await assert.rejects(as(db, inactive, tx => status(tx, bo.startUrl)), { code: "PT403" });
  assert.deepEqual(await as(db, owner, tx => status(tx, bo.startUrl)), { origin: seedOrigin, status: "verified_staging" });
  assert.deepEqual(await as(db, owner, tx => status(tx, seedOrigin + "/orders/1")), { origin: seedOrigin, status: "verified_staging" });
  for (const [url, expectedOrigin] of [[origin + "/", origin], ["https://sub.staging-bo.jogjacodinghouse.com/", "https://sub.staging-bo.jogjacodinghouse.com"],
    ["https://staging-bo.jogjacodinghouse.com:8443/", "https://staging-bo.jogjacodinghouse.com:8443"], ["http://staging-bo.jogjacodinghouse.com/", null]]) {
    assert.deepEqual(await as(db, owner, tx => status(tx, url)), { origin: expectedOrigin, status: "unverified" }, url);
  }
  await assert.rejects(as(db, owner, tx => status(tx, "https://x.com/" + "a".repeat(2100))), { code: "PT400" });
  await setTrust(false);
  assert.equal((await as(db, owner, tx => status(tx, bo.startUrl))).status, "unverified");
  await setTrust(true);

  // 3. write_draft: focus and options
  for (const focus of [sixFocus, ["passive_security"], ["validation", "data_consistency"], ["functional", "visual", "content"]]) {
    await as(db, owner, tx => write(tx, { ...bo, focus }, boTargets));
  }
  for (const focus of [[...sixFocus, "functional"], ["performance"], ["functional", "functional"], "functional"]) {
    await assert.rejects(as(db, owner, tx => write(tx, { ...bo, focus }, boTargets)), { code: "PT400", message: "INVALID_REQUEST" }, JSON.stringify(focus));
  }
  await as(db, owner, tx => write(tx, bo, boTargets)); // no options (legacy shape)
  await as(db, owner, tx => write(tx, { ...bo, options: { submitDummyData: false } }, boTargets));
  await as(db, owner, tx => write(tx, { ...bo, options: dummyOn }, boTargets));
  for (const options of [{ submitDummyData: "yes" }, { submitDummyData: true, extra: 1 }, {}, null, [], "x", { submitdummydata: true }]) {
    await assert.rejects(as(db, owner, tx => write(tx, { ...bo, options }, boTargets)), { code: "PT400", message: "INVALID_REQUEST" }, JSON.stringify(options));
  }
  await assert.rejects(as(db, owner, tx => write(tx, { ...bo, other: 1 }, boTargets)), { code: "PT400" });
  await setTrust(false);
  await as(db, owner, tx => write(tx, { ...bo, options: dummyOn }, boTargets)); // trust is not checked when saving a draft
  await setTrust(true);

  // 4. start
  const snapshotOf = id => db.query("SELECT snapshot FROM public.qa_bug_hunt_snapshots WHERE snapshot_id=$1", [id]).then(r => r.rows[0].snapshot);
  const startFor = async (briefValue, targetValue = boTargets, requestKey = randomUUID()) => {
    const d = await as(db, owner, tx => write(tx, briefValue, targetValue));
    return { draft: d, key: requestKey, result: await as(db, owner, tx => start(tx, d.draftId, d.revision, requestKey)) };
  };
  const dummyRun = await startFor({ ...bo, focus: sixFocus, options: dummyOn });
  const dummySnapshot = await snapshotOf(dummyRun.result.snapshotId);
  assert.equal(dummySnapshot.policyVersion, "bug-hunt-policy-v2");
  assert.equal(dummySnapshot.authorization.origin, seedOrigin);
  assert.equal(dummySnapshot.authorization.originCheck.status, "verified_staging");
  assert.equal(dummySnapshot.authorization.originCheck.source, "server_registry");
  assert.ok(dummySnapshot.authorization.originCheck.checkedAt);
  assert.equal(dummySnapshot.brief.options.submitDummyData, true);
  assert.equal("mode" in dummySnapshot.authorization, false, "mode is derived at dispatch, not stored");
  const countsBefore = [await count(db, "qa_bug_hunt_snapshots"), await count(db, "qa_bug_hunt_runs")];
  const unlistedBrief = { ...brief, startUrl: origin + "/", options: dummyOn };
  for (const [name, briefValue, t] of [["unlisted origin", unlistedBrief, targets],
    ["production label on trusted origin", { ...bo, environmentId: "production", options: dummyOn }, boTargets],
    ["development label on trusted origin", { ...bo, environmentId: "development", options: dummyOn }, boTargets],
    ["other label on trusted origin", { ...bo, environmentId: "other", options: dummyOn }, boTargets]]) {
    const d = await as(db, owner, tx => write(tx, briefValue, t));
    await assert.rejects(as(db, owner, tx => start(tx, d.draftId, d.revision, randomUUID())), { code: "PT422", message: "ORIGIN_NOT_TRUSTED" }, name);
  }
  await setTrust(false);
  const revokedDraft = await as(db, owner, tx => write(tx, { ...bo, options: dummyOn }, boTargets));
  await assert.rejects(as(db, owner, tx => start(tx, revokedDraft.draftId, 1, randomUUID())), { code: "PT422", message: "ORIGIN_NOT_TRUSTED" });
  await setTrust(true);
  assert.deepEqual([await count(db, "qa_bug_hunt_snapshots"), await count(db, "qa_bug_hunt_runs")], countsBefore, "refused starts leave no snapshot/run rows");
  const readonlyRuns = {
    unlisted: await startFor({ ...brief, options: { submitDummyData: false } }, targets),
    production: await startFor({ ...bo, environmentId: "production" }),
    toggleOff: await startFor({ ...bo, options: { submitDummyData: false } }),
    noOptions: await startFor(bo),
  };
  assert.equal((await snapshotOf(readonlyRuns.unlisted.result.snapshotId)).authorization.originCheck.status, "unverified");
  assert.equal((await snapshotOf(readonlyRuns.production.result.snapshotId)).authorization.originCheck.status, "production");
  assert.equal((await snapshotOf(readonlyRuns.noOptions.result.snapshotId)).authorization.originCheck.status, "verified_staging");
  assert.equal((await snapshotOf(readonlyRuns.noOptions.result.snapshotId)).brief.options, undefined, "no default is injected into the brief");

  // 5. replay survives revocation (idempotency)
  await setTrust(false);
  assert.deepEqual(await as(db, owner, tx => start(tx, dummyRun.draft.draftId, dummyRun.draft.revision, dummyRun.key)), { ...dummyRun.result, replay: true });
  await setTrust(true);

  // 6. claim_dispatch re-verifies on dispatch, retry and reconcile
  const runState = id => db.query("SELECT delivery_status,active_attempt_id,status,version FROM public.qa_bug_hunt_runs WHERE run_id=$1", [id]).then(r => r.rows[0]);
  const claimFor = (runId, retry = false, reconcile = false) => as(db, owner, tx => claim(tx, retry, reconcile, runId));
  const outcomeFor = (runId, attempt, value) => as(db, owner, tx => rpc(tx, "SELECT public.qa_bug_hunt_record_webhook_outcome($1,$2,$3,NULL,NULL) value", [runId, attempt, value]));
  const refuse = async (runId, retry, reconcile, name) => {
    const [before, attempts] = [await runState(runId), await count(db, "qa_bug_hunt_dispatch_attempts")];
    await setTrust(false);
    try { await assert.rejects(claimFor(runId, retry, reconcile), { code: "PT422", message: "ORIGIN_NOT_TRUSTED" }, name); }
    finally { await setTrust(true); }
    assert.deepEqual(await runState(runId), before, name + ": run state unchanged");
    assert.equal(await count(db, "qa_bug_hunt_dispatch_attempts"), attempts, name + ": no new attempt");
  };
  const A = dummyRun.result.runId;
  await refuse(A, false, false, "dispatch");
  const firstClaim = await claimFor(A);
  assert.equal(firstClaim.authorization.mode, "staging_dummy_submit");
  assert.equal(firstClaim.authorization.origin, seedOrigin);
  assert.equal(firstClaim.authorization.originCheck.status, "verified_staging");
  assert.equal(firstClaim.authorization.originCheck.source, "server_registry");
  assert.ok(firstClaim.authorization.originCheck.checkedAt);
  await outcomeFor(A, firstClaim.attemptId, "rejected");
  await refuse(A, true, false, "retry");
  const retried = await claimFor(A, true);
  assert.equal(retried.authorization.mode, "staging_dummy_submit");
  await outcomeFor(A, retried.attemptId, "unknown");
  await refuse(A, false, true, "reconcile");
  const reconciled = await claimFor(A, false, true);
  assert.equal(reconciled.authorization.mode, "staging_dummy_submit");
  await outcomeFor(A, reconciled.attemptId, "accepted");
  assert.equal((await claimFor(A)).replay, true, "accepted run replays without re-checking trust");
  await setTrust(false);
  const replayWhileRevoked = await claimFor(A);
  assert.equal(replayWhileRevoked.replay, true); assert.equal("authorization" in replayWhileRevoked, false);
  await setTrust(true);
  // read-only runs are unaffected by revocation and never upgraded
  await setTrust(false);
  for (const [name, hunt, expectedStatus] of [["toggle off", readonlyRuns.toggleOff, "unverified"], ["no options", readonlyRuns.noOptions, "unverified"],
    ["production", readonlyRuns.production, "production"], ["unlisted origin", readonlyRuns.unlisted, "unverified"]]) {
    const ok = await claimFor(hunt.result.runId);
    assert.equal(ok.authorization.mode, "readonly", name); assert.equal(ok.authorization.originCheck.status, expectedStatus, name);
    await outcomeFor(hunt.result.runId, ok.attemptId, "accepted");
  }
  await setTrust(true);

  // 7. legacy snapshot ('{}' from 018 seed) is read-only, never errors, never upgraded
  const legacyClaim = await as(db, legacyOwner, tx => claim(tx, false, false, legacyRun));
  assert.equal(legacyClaim.authorization.mode, "readonly"); assert.equal(legacyClaim.authorization.originCheck.status, "legacy_snapshot");
  for (const [snapshot, mode, statusValue] of [
    ["{}", "readonly", "legacy_snapshot"],
    [JSON.stringify({ policyVersion: "open-readonly-v1", brief: { ...bo, options: dummyOn } }), "readonly", "legacy_snapshot"],
    [JSON.stringify({ policyVersion: "bug-hunt-policy-v2", brief: { ...bo, options: dummyOn } }), "staging_dummy_submit", "verified_staging"],
    [JSON.stringify({ policyVersion: "bug-hunt-policy-v2", brief: { ...bo, environmentId: "production", options: dummyOn } }), "readonly", "production"],
    [JSON.stringify({ policyVersion: "bug-hunt-policy-v2", brief: { ...bo, options: { submitDummyData: false } } }), "readonly", "verified_staging"],
    [JSON.stringify({ policyVersion: "bug-hunt-policy-v2", brief: { ...bo, startUrl: origin + "/", options: dummyOn } }), "readonly", "unverified"]]) {
    const value = (await db.query("SELECT public.qa_bug_hunt_run_authorization($1::jsonb) value", [snapshot])).rows[0].value;
    assert.equal(value.mode, mode, snapshot); assert.equal(value.status, statusValue, snapshot);
  }
  console.log("PASS 022: trusted-origin seed/RLS/CHECK/immutability, preflight RPC, 6 focus + options validation, start refusal without rows, replay after revoke,");
  console.log("     claim re-verification on dispatch/retry/reconcile with unchanged state, read-only runs unaffected, legacy snapshots never upgraded");
} finally {
  if (db) await db.close();
  await rm(directory, { recursive: true, force: true });
}
