// Runs against embedded PostgreSQL with synthetic local Storage catalog rows.
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { randomUUID, createHash } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
const { PGlite } = createRequire(import.meta.url)(process.env.QA_AUTOMATION_PGLITE_MODULE || "@electric-sql/pglite");
const db = await PGlite.create();
const hash = value => createHash("sha256").update(value).digest("hex");
const owner = randomUUID(), other = randomUUID(), runKey = randomUUID();
const credential = randomUUID(), cap = randomUUID(), newCap = randomUUID();
async function as(user, capability, operation, fn) {
  return db.transaction(async tx => {
    await tx.exec(user ? "SET LOCAL ROLE authenticated" : "SET LOCAL ROLE anon");
    await tx.query("SELECT set_config('request.jwt.claim.sub',$1,true),set_config('request.headers',$2,true),set_config('request.operation',$3,true)",
      [user || "", JSON.stringify({"x-qa-automation-capability":capability || ""}), operation]);
    return fn(tx);
  });
}
const rpc = async (tx, sql, args) => (await tx.query("SELECT public."+sql+" AS value",args)).rows[0].value;
try {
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

  const dir = new URL("../supabase/migrations/",import.meta.url);
  for (const file of (await readdir(dir)).filter(n=>n.endsWith(".sql")).sort()) await db.exec(await readFile(new URL(file,dir),"utf8"));
  for (const id of [owner,other]) {
    await db.query("INSERT INTO auth.users VALUES($1)",[id]);
    await db.query("INSERT INTO public.qa_members VALUES($1,true)",[id]);
  }
  await db.query("INSERT INTO public.qa_staging_runner_credentials VALUES($1)",[hash(credential)]);
  const csv="Case ID,Title\na,Example\n";
  const source={kind:"uploaded_csv",fileName:"source.csv",sha256:hash(csv),rawCsv:csv};
  const options={environment:"production",targetUrl:"https://approved.example.org/",scopeUrls:["https://approved.example.org/"],securityPolicy:{mode:"readonly",allowFormSubmit:false}};
  const cases=[{caseKey:"a",title:"Example",expected:"Example",skip:false}];
  const create=(tx)=>rpc(tx,"qa_create_automation_run($1,$2,$3,$4,$5,$6,$7)",[source,options,JSON.stringify(cases),"",runKey,hash(csv),credential]);
  const created=await as(owner,null,"",create), id=created.run.run_id, attempt=created.run.execution_attempt_id;
  assert.equal(created.run.status,"queued"); assert.equal((await as(owner,null,"",create)).replay,true);
  const bind=(execution,secret)=>as(owner,null,"",tx=>rpc(tx,"qa_bind_automation_run_cap($1,$2,$3,now()+interval '1 hour',$4)",[id,execution,hash(secret),credential]));
  await bind(attempt,cap);
  const outcome=(execution,status)=>as(owner,null,"",tx=>rpc(tx,"qa_record_automation_dispatch_outcome($1,$2,$3,null,$4)",[id,execution,status,credential]));
  const retry=()=>as(owner,null,"",tx=>rpc(tx,"qa_prepare_automation_retry($1)",[id]));
  await outcome(attempt,"unknown"); assert.equal((await retry()).execution_attempt_id,attempt);
  await bind(attempt,cap); await outcome(attempt,"rejected");
  const next=(await retry()).execution_attempt_id;
  assert.notEqual(next,attempt); await bind(next,newCap);
  const machine=(fn)=>as(null,newCap,"",fn);
  await assert.rejects(as(null,cap,"",tx=>rpc(tx,"qa_automation_machine_context($1)",[id])),{code:"PT401"});
  assert.equal((await machine(tx=>rpc(tx,"qa_automation_machine_context($1)",[id]))).rawCsv,csv);
  const callback=(execution,status,results)=>machine(tx=>rpc(tx,"qa_apply_automation_callback($1,$2,$3,'',null,null,null,$4)",[id,execution,status,JSON.stringify(results)]));
  await assert.rejects(callback(attempt,"running",[]),{code:"PT409"});
  await callback(next,"running",[]);
  const result=[{caseKey:"a",status:"fail",actualResult:"Mismatch"}];
  assert.equal((await callback(next,"completed",result)).replay,false);
  assert.equal((await callback(next,"completed",result)).replay,true);
  await assert.rejects(callback(next,"running",[]),{code:"PT409"});
  assert.equal((await db.query("SELECT occurrence_count FROM public.qa_bug_report_drafts")).rows[0].occurrence_count,1);
  const reserve=(sha)=>machine(tx=>rpc(tx,"qa_reserve_automation_artifact($1,$2,'playwright_bundle','a.spec.ts',2,'text/plain',$3)",[id,next,sha]));
  const a=await reserve(hash("ok"));
  const insert=(who,secret)=>as(who,secret,"object.upload",tx=>tx.query("INSERT INTO storage.objects(bucket_id,name,metadata) VALUES('qa-automation-artifacts',$1,$2)",[a.object_name,{size:2}]));
  await assert.rejects(insert(other,null),{code:"42501"});
  await insert(null,newCap);
  await machine(tx=>rpc(tx,"qa_finish_automation_artifact($1,$2,'playwright_bundle',$3)",[id,next,hash("ok")]));
  assert.ok((await reserve(hash("ok"))).ready_at);
  await assert.rejects(reserve(hash("different")),{code:"PT409"});
  const visible=(who,op)=>as(who,null,op,tx=>tx.query("SELECT name FROM storage.objects WHERE name=$1",[a.object_name]));
  assert.equal((await visible(owner,"object.get_authenticated_info")).rows.length,1);
  assert.equal((await visible(other,"object.get_authenticated")).rows.length,0);
  assert.equal((await visible(owner,"object.list")).rows.length,0);
  console.log("PASS migrations 001-021, create/retry/key rotation, machine context, callback replay/regression, bug deduplication, artifact replay/conflict, owner and Storage RLS");
} finally { await db.close(); }
