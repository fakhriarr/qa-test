BEGIN;
SET LOCAL lock_timeout = '5s';

ALTER TABLE public.qa_test_runs
  DROP CONSTRAINT qa_test_runs_mode_check, DROP CONSTRAINT qa_test_runs_environment_check,
  DROP CONSTRAINT qa_test_runs_env_consistency, DROP CONSTRAINT qa_test_runs_status_check,
  ADD CHECK (mode IN ('limited_functional_fixture','registered_staging_readonly','openbot_playwright')),
  ADD CHECK (environment IN ('synthetic_fixture','registered_staging','staging','production')),
  ADD CHECK (status IN ('created','queued','running','completed','failed')),
  ADD CONSTRAINT qa_test_runs_env_consistency CHECK (
    (mode='limited_functional_fixture' AND environment='synthetic_fixture' AND test_environment_id IS NULL)
    OR (mode='registered_staging_readonly' AND environment='registered_staging' AND test_environment_id IS NOT NULL)
    OR (mode='openbot_playwright' AND environment IN ('staging','production') AND environment_base_url LIKE 'https://%')),
  ADD execution_attempt_id uuid,
  ADD delivery_status text NOT NULL DEFAULT 'not_applicable' CHECK (delivery_status IN ('not_applicable','pending','sending','accepted','rejected','unknown')),
  ADD scope_urls jsonb NOT NULL DEFAULT '[]' CHECK(jsonb_typeof(scope_urls)='array'),
  ADD all_cases_selected boolean NOT NULL DEFAULT false, ADD security_policy jsonb, ADD prohibitions text NOT NULL DEFAULT '' CHECK(length(prohibitions)<=2000),
  ADD summary_text text NOT NULL DEFAULT '' CHECK(length(summary_text)<=2000),
  ADD last_error text CHECK(length(last_error)<=1000), ADD dispatched_at timestamptz,
  ADD callback_received_at timestamptz, ADD callback_fingerprint text,
  ADD version integer NOT NULL DEFAULT 1;

ALTER TABLE public.qa_test_run_cases DROP CONSTRAINT qa_test_run_cases_scenario_id_check,
  ADD CHECK(scenario_id IS NULL OR scenario_id='openbot_playwright' OR public.qa_approved_fixture_scenario_title(scenario_id) IS NOT NULL),
  ADD error_message text NOT NULL DEFAULT '' CHECK(length(error_message)<=2000),
  ADD evidence_url text NOT NULL DEFAULT '' CHECK(length(evidence_url)<=2048);
ALTER TABLE public.qa_bug_report_drafts DROP CONSTRAINT qa_bug_report_drafts_scenario_id_check,
  DROP CONSTRAINT qa_bug_report_drafts_environment_check,
  ADD CHECK(scenario_id='openbot_playwright' OR public.qa_approved_fixture_scenario_title(scenario_id) IS NOT NULL),
  ADD CHECK(environment IN ('synthetic_fixture','registered_staging','staging','production'));

CREATE TABLE public.qa_automation_run_caps(
  run_id uuid PRIMARY KEY REFERENCES public.qa_test_runs ON DELETE CASCADE, owner_id uuid NOT NULL,
  execution_attempt_id uuid NOT NULL, secret_hash text NOT NULL CHECK(secret_hash ~ '^[0-9a-f]{64}$'),
  expires_at timestamptz NOT NULL, updated_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE TABLE public.qa_automation_run_artifacts(
  artifact_id uuid PRIMARY KEY DEFAULT gen_random_uuid(), run_id uuid NOT NULL REFERENCES public.qa_test_runs ON DELETE CASCADE,
  owner_id uuid NOT NULL, kind text NOT NULL CHECK(kind IN ('updated_workbook','playwright_bundle')),
  file_name text NOT NULL CHECK(file_name ~ '^[A-Za-z0-9][A-Za-z0-9_. -]{0,119}$'),
  content_type text NOT NULL, size_bytes integer NOT NULL CHECK(size_bytes BETWEEN 1 AND 5242880),
  sha256 text NOT NULL CHECK(sha256 ~ '^[0-9a-f]{64}$'),
  object_name text GENERATED ALWAYS AS (owner_id::text || '/automation-results/' || run_id::text || '/' || kind || '/' || file_name) STORED,
  deliverable_version_id uuid REFERENCES public.qa_artifact_versions(version_id), ready_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(), UNIQUE(run_id,kind)
);
ALTER TABLE public.qa_automation_run_caps ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.qa_automation_run_artifacts ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.qa_automation_run_caps,public.qa_automation_run_artifacts FROM PUBLIC,anon,authenticated;
GRANT SELECT ON public.qa_automation_run_artifacts TO authenticated;
CREATE POLICY automation_owner ON public.qa_automation_run_artifacts FOR SELECT TO authenticated
  USING(owner_id=(SELECT auth.uid()) AND ready_at IS NOT NULL AND EXISTS(
    SELECT 1 FROM public.qa_members WHERE user_id=(SELECT auth.uid()) AND active));

CREATE FUNCTION public.qa_automation_cap_hash() RETURNS text LANGUAGE sql STABLE SET search_path='' AS $$
  SELECT encode(sha256(convert_to(nullif(current_setting('request.headers',true),'')::jsonb->>'x-qa-automation-capability','UTF8')),'hex')
$$;

-- Caller-provided capability hashes require a separate, provisioned server credential.
CREATE FUNCTION public.qa_automation_require_server(p_secret text) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
BEGIN
  IF NOT EXISTS(SELECT 1 FROM public.qa_staging_runner_credentials
    WHERE secret_digest=encode(sha256(convert_to(p_secret,'UTF8')),'hex')) THEN
    RAISE EXCEPTION 'UNAUTHORIZED_RUNNER' USING ERRCODE='PT401';
  END IF;
END $$;

CREATE FUNCTION public.qa_create_automation_run(p_source jsonb,p_options jsonb,p_cases jsonb,p_note text,
  p_idempotency_key uuid,p_fingerprint text,p_runner_secret text) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
DECLARE
  u uuid:=public.qa_actor(); r public.qa_test_runs; v public.qa_artifact_versions;
  kind text:=p_source->>'kind'; fname text:=p_source->>'fileName'; digest text:=p_source->>'sha256';
  raw_csv text:=p_source->>'rawCsv'; sid uuid; n integer:=jsonb_array_length(p_cases);
  env text:=p_options->>'environment'; target text:=p_options->>'targetUrl';
BEGIN
  PERFORM public.qa_automation_require_server(p_runner_secret);
  IF n IS NULL OR n NOT BETWEEN 1 AND 200 OR env IS NULL OR env NOT IN ('production','staging')
    OR target IS NULL OR target NOT LIKE 'https://%' OR (env='production' AND
    NOT coalesce((p_options->'securityPolicy') @> '{"mode":"readonly","allowFormSubmit":false}',false))
    THEN RAISE EXCEPTION 'INVALID_REQUEST' USING ERRCODE='PT400'; END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended(u::text || ':' || p_idempotency_key::text,0));
  SELECT * INTO r FROM public.qa_test_runs WHERE owner_id=u AND idempotency_key=p_idempotency_key;
  IF FOUND THEN
    IF r.mode<>'openbot_playwright' OR r.request_fingerprint IS DISTINCT FROM p_fingerprint THEN
      RAISE EXCEPTION 'IDEMPOTENCY_CONFLICT' USING ERRCODE='PT409'; END IF;
    RETURN jsonb_build_object('run',to_jsonb(r),'replay',true);
  END IF;
  IF kind='job_version' THEN
    SELECT av.* INTO v FROM public.qa_artifact_versions av JOIN public.qa_artifacts a USING(owner_id,deliverable_id,job_id)
      WHERE av.owner_id=u AND av.version_id=(p_source->>'versionId')::uuid AND av.ready_at IS NOT NULL
      AND av.job_id=(p_source->>'jobId')::uuid AND av.deliverable_id=(p_source->>'deliverableId')::uuid AND a.kind='test_case';
    IF NOT FOUND OR v.sha256 IS DISTINCT FROM digest THEN RAISE EXCEPTION 'ARTIFACT_NOT_FOUND' USING ERRCODE='PT404'; END IF;
    fname:=v.file_name;
  ELSIF kind='uploaded_csv' THEN
    IF digest IS DISTINCT FROM encode(sha256(convert_to(raw_csv,'UTF8')),'hex') THEN RAISE EXCEPTION 'INVALID_REQUEST' USING ERRCODE='PT400'; END IF;
    INSERT INTO public.qa_testing_csv_sources(owner_id,file_name,size_bytes,sha256,row_count,raw_csv)
      VALUES(u,fname,octet_length(raw_csv),digest,n,raw_csv) ON CONFLICT(owner_id,sha256,file_name) DO NOTHING;
    SELECT source_id INTO STRICT sid FROM public.qa_testing_csv_sources WHERE owner_id=u AND file_name=fname AND sha256=digest;
  ELSIF kind='uploaded_xlsx' THEN
    IF NOT EXISTS(SELECT 1 FROM storage.objects WHERE bucket_id='qa-testing-workbooks' AND name=u::text || '/sources/' || digest || '.xlsx')
      THEN RAISE EXCEPTION 'ARTIFACT_NOT_FOUND' USING ERRCODE='PT404'; END IF;
  ELSE RAISE EXCEPTION 'INVALID_REQUEST' USING ERRCODE='PT400';
  END IF;
  INSERT INTO public.qa_test_runs(owner_id,job_id,execution_id,deliverable_id,version_id,version_number,file_name,file_sha256,
    idempotency_key,request_fingerprint,mode,environment,status,note,total_cases,source_kind,csv_source_id,environment_name,
    environment_base_url,execution_attempt_id,delivery_status,scope_urls,security_policy,prohibitions,all_cases_selected)
    VALUES(u,v.job_id,v.execution_id,v.deliverable_id,v.version_id,coalesce(v.version_number,1),fname,digest,p_idempotency_key,
    p_fingerprint,'openbot_playwright',env,'queued',p_note,n,kind,sid,env,target,gen_random_uuid(),'pending',
    p_options->'scopeUrls',p_options->'securityPolicy',coalesce(p_options->>'prohibitions',''),coalesce((p_source->>'allCasesSelected')::boolean,false)) RETURNING * INTO r;
  INSERT INTO public.qa_test_run_cases(run_id,owner_id,case_index,case_key,case_title,reference_expected,
    scenario_id,scenario_title,skip_requested,status)
    SELECT r.run_id,u,idx-1,c->>'caseKey',c->>'title',c->>'expected','openbot_playwright','OpenBot Playwright',
      (c->>'skip')::boolean,CASE WHEN (c->>'skip')::boolean THEN 'skipped' ELSE 'pending' END
      FROM jsonb_array_elements(p_cases) WITH ORDINALITY t(c,idx);
  RETURN jsonb_build_object('run',to_jsonb(r),'replay',false);
END $$;

CREATE FUNCTION public.qa_bind_automation_run_cap(p_run_id uuid,p_execution_attempt_id uuid,p_secret_hash text,p_expires_at timestamptz,p_runner_secret text)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
DECLARE r public.qa_test_runs; u uuid:=public.qa_actor();
BEGIN
  PERFORM public.qa_automation_require_server(p_runner_secret);
  SELECT * INTO r FROM public.qa_test_runs WHERE run_id=p_run_id AND owner_id=u AND mode='openbot_playwright' FOR UPDATE;
  IF NOT FOUND OR r.execution_attempt_id IS DISTINCT FROM p_execution_attempt_id THEN RAISE EXCEPTION 'EXECUTION_CONFLICT' USING ERRCODE='PT409'; END IF;
  IF r.status IN ('completed','failed') OR r.delivery_status NOT IN ('pending','rejected','unknown') THEN RETURN false; END IF;
  IF p_expires_at<=clock_timestamp() OR p_expires_at>clock_timestamp()+interval '2 hours' THEN RAISE EXCEPTION 'INVALID_REQUEST' USING ERRCODE='PT400'; END IF;
  IF EXISTS(SELECT 1 FROM public.qa_automation_run_artifacts WHERE run_id=r.run_id AND ready_at IS NOT NULL) THEN
    RAISE EXCEPTION 'EXECUTION_CONFLICT' USING ERRCODE='PT409'; END IF;
  INSERT INTO public.qa_automation_run_caps(run_id,owner_id,execution_attempt_id,secret_hash,expires_at)
    VALUES(r.run_id,u,p_execution_attempt_id,p_secret_hash,p_expires_at)
    ON CONFLICT(run_id) DO UPDATE SET execution_attempt_id=excluded.execution_attempt_id,secret_hash=excluded.secret_hash,
    expires_at=excluded.expires_at,updated_at=clock_timestamp();
  UPDATE public.qa_test_runs SET delivery_status='sending',dispatched_at=clock_timestamp(),version=version+1 WHERE run_id=r.run_id;
  RETURN true;
END $$;

CREATE FUNCTION public.qa_record_automation_dispatch_outcome(p_run_id uuid,p_execution_attempt_id uuid,p_delivery_status text,p_last_error text,p_runner_secret text)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
BEGIN
  PERFORM public.qa_automation_require_server(p_runner_secret);
  IF p_delivery_status NOT IN ('accepted','unknown','rejected') THEN RAISE EXCEPTION 'INVALID_REQUEST' USING ERRCODE='PT400'; END IF;
  UPDATE public.qa_test_runs SET delivery_status=p_delivery_status,last_error=p_last_error,version=version+1
    WHERE run_id=p_run_id AND owner_id=public.qa_actor() AND execution_attempt_id=p_execution_attempt_id AND delivery_status='sending';
END $$;

CREATE FUNCTION public.qa_prepare_automation_retry(p_run_id uuid) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
DECLARE r public.qa_test_runs;
BEGIN
  SELECT * INTO r FROM public.qa_test_runs WHERE owner_id=public.qa_actor() AND run_id=p_run_id AND mode='openbot_playwright' FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'TEST_RUN_NOT_FOUND' USING ERRCODE='PT404'; END IF;
  IF r.status IN ('completed','failed') OR (r.delivery_status NOT IN ('pending','rejected','unknown')
    AND NOT (r.delivery_status='sending' AND r.dispatched_at<clock_timestamp()-interval '30 seconds')) OR EXISTS(
      SELECT 1 FROM public.qa_automation_run_artifacts WHERE run_id=r.run_id AND ready_at IS NOT NULL)
    THEN RAISE EXCEPTION 'EXECUTION_CONFLICT' USING ERRCODE='PT409'; END IF;
  UPDATE public.qa_test_runs SET execution_attempt_id=CASE WHEN delivery_status='rejected' THEN gen_random_uuid() ELSE execution_attempt_id END,
    delivery_status='pending',version=version+1 WHERE run_id=p_run_id RETURNING * INTO r;
  RETURN to_jsonb(r);
END $$;

CREATE FUNCTION public.qa_automation_valid_cap(p_run_id uuid) RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path='' AS $$
  SELECT (SELECT auth.uid()) IS NULL AND EXISTS(SELECT 1 FROM public.qa_automation_run_caps c
    JOIN public.qa_test_runs r USING(run_id,owner_id,execution_attempt_id) JOIN public.qa_members m ON m.user_id=c.owner_id AND m.active
    WHERE c.run_id=p_run_id AND c.expires_at>statement_timestamp() AND c.secret_hash=public.qa_automation_cap_hash())
$$;
CREATE FUNCTION public.qa_automation_machine_context(p_run_id uuid) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
DECLARE r public.qa_test_runs; path text; csv text;
BEGIN
  IF NOT public.qa_automation_valid_cap(p_run_id) THEN RAISE EXCEPTION 'UNAUTHORIZED_CALLBACK' USING ERRCODE='PT401'; END IF;
  SELECT * INTO STRICT r FROM public.qa_test_runs WHERE run_id=p_run_id;
  IF r.source_kind='job_version' THEN SELECT object_name INTO path FROM public.qa_artifact_versions WHERE version_id=r.version_id AND owner_id=r.owner_id;
  ELSIF r.source_kind='uploaded_xlsx' THEN path:=r.owner_id::text||'/sources/'||r.file_sha256||'.xlsx';
  ELSE SELECT raw_csv INTO csv FROM public.qa_testing_csv_sources WHERE source_id=r.csv_source_id AND owner_id=r.owner_id; END IF;
  RETURN jsonb_build_object('executionId',r.execution_attempt_id,'sourceKind',r.source_kind,'fileName',r.file_name,
    'sha256',r.file_sha256,'path',path,'rawCsv',csv);
END $$;

CREATE FUNCTION public.qa_apply_automation_callback(p_run_id uuid,p_execution_attempt_id uuid,p_status text,p_summary text,
  p_error text,p_started_at timestamptz,p_finished_at timestamptz,p_cases jsonb)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
DECLARE r public.qa_test_runs; c public.qa_test_run_cases; item jsonb; outcome text; actual text; expected text; evidence text;
  fp text:=encode(sha256(convert_to(jsonb_build_array(p_status,p_summary,p_error,p_started_at,p_finished_at,p_cases)::text,'UTF8')),'hex');
BEGIN
  SELECT * INTO r FROM public.qa_test_runs WHERE run_id=p_run_id FOR UPDATE;
  IF NOT public.qa_automation_valid_cap(p_run_id) THEN RAISE EXCEPTION 'UNAUTHORIZED_CALLBACK' USING ERRCODE='PT401'; END IF;
  IF r.execution_attempt_id IS DISTINCT FROM p_execution_attempt_id THEN RAISE EXCEPTION 'EXECUTION_CONFLICT' USING ERRCODE='PT409'; END IF;
  IF r.callback_fingerprint=fp THEN RETURN jsonb_build_object('ok',true,'replay',true); END IF;
  IF r.status IN ('completed','failed') OR p_status NOT IN ('running','completed','failed') OR p_finished_at<p_started_at
    THEN RAISE EXCEPTION 'EXECUTION_CONFLICT' USING ERRCODE='PT409'; END IF;
  FOR item IN SELECT value FROM jsonb_array_elements(p_cases) LOOP
    SELECT * INTO c FROM public.qa_test_run_cases WHERE run_id=p_run_id AND case_key=item->>'caseKey';
    outcome:=CASE item->>'status' WHEN 'pass' THEN 'passed' WHEN 'fail' THEN 'failed' WHEN 'skipped' THEN 'skipped' WHEN 'blocked' THEN 'blocked' END;
    actual:=coalesce(item->>'actualResult',''); expected:=coalesce(nullif(item->>'expectedResult',''),c.reference_expected);
    IF NOT FOUND OR outcome IS NULL OR (c.status<>'pending' AND (c.status<>outcome OR (NOT c.skip_requested AND c.actual_text<>actual)))
      THEN RAISE EXCEPTION 'EXECUTION_CONFLICT' USING ERRCODE='PT409'; END IF;
    IF c.status<>'pending' THEN CONTINUE; END IF;
    evidence:=left(coalesce(nullif(item->>'evidenceUrl',''),actual),1000);
    UPDATE public.qa_test_run_cases SET status=outcome,actual_text=actual,expected_text=expected,
      evidence_url=coalesce(item->>'evidenceUrl',''),evidence_summary=evidence,error_message=coalesce(item->>'errorMessage',''),
      block_reason=CASE WHEN outcome='blocked' THEN left(coalesce(nullif(item->>'errorMessage',''),actual),500) ELSE '' END,
      duration_ms=(item->>'durationMs')::int,started_at=p_started_at,finished_at=coalesce(p_finished_at,clock_timestamp())
      WHERE run_case_id=c.run_case_id;
    IF outcome='failed' AND length(trim(actual))>0 THEN
      PERFORM public.qa_link_failure_bug_draft(r.owner_id,r.run_id,c.run_case_id,r.environment,c.case_key,c.scenario_id,c.case_title,
        coalesce(nullif(expected,''),c.case_title),actual,evidence,r.test_environment_id);
    END IF;
  END LOOP;
  IF p_status='completed' AND EXISTS(SELECT 1 FROM public.qa_test_run_cases WHERE run_id=p_run_id AND status='pending')
    THEN RAISE EXCEPTION 'EXECUTION_CONFLICT' USING ERRCODE='PT409'; END IF;
  IF p_status='failed' THEN
    UPDATE public.qa_test_run_cases SET status='blocked',block_reason=left(coalesce(p_error,'Runner berhenti.'),500),
      finished_at=coalesce(p_finished_at,clock_timestamp()) WHERE run_id=p_run_id AND status='pending';
  END IF;
  UPDATE public.qa_test_runs SET (passed_cases,failed_cases,blocked_cases,skipped_cases)=
    (SELECT count(*) FILTER(WHERE status='passed'),count(*) FILTER(WHERE status='failed'),count(*) FILTER(WHERE status='blocked'),
      count(*) FILTER(WHERE status='skipped') FROM public.qa_test_run_cases WHERE run_id=p_run_id),
    status=p_status,summary_text=p_summary,last_error=p_error,delivery_status='accepted',callback_received_at=clock_timestamp(),
    started_at=coalesce(started_at,p_started_at,clock_timestamp()),finished_at=CASE WHEN p_status<>'running' THEN coalesce(p_finished_at,clock_timestamp()) END,
    version=version+1,updated_at=clock_timestamp(),callback_fingerprint=fp WHERE run_id=p_run_id;
  RETURN jsonb_build_object('ok',true,'replay',false);
END $$;

CREATE FUNCTION public.qa_reserve_automation_artifact(p_run_id uuid,p_execution_attempt_id uuid,p_kind text,p_file_name text,
  p_size_bytes integer,p_content_type text,p_sha256 text) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
DECLARE r public.qa_test_runs; a public.qa_automation_run_artifacts;
BEGIN
  SELECT * INTO r FROM public.qa_test_runs WHERE run_id=p_run_id FOR UPDATE;
  IF NOT public.qa_automation_valid_cap(p_run_id) THEN RAISE EXCEPTION 'UNAUTHORIZED_CALLBACK' USING ERRCODE='PT401'; END IF;
  IF r.execution_attempt_id IS DISTINCT FROM p_execution_attempt_id THEN RAISE EXCEPTION 'EXECUTION_CONFLICT' USING ERRCODE='PT409'; END IF;
  INSERT INTO public.qa_automation_run_artifacts(run_id,owner_id,kind,file_name,content_type,size_bytes,sha256)
    VALUES(p_run_id,r.owner_id,p_kind,p_file_name,p_content_type,p_size_bytes,p_sha256) ON CONFLICT(run_id,kind) DO NOTHING;
  SELECT * INTO STRICT a FROM public.qa_automation_run_artifacts WHERE run_id=p_run_id AND kind=p_kind;
  IF (a.sha256,a.file_name,a.size_bytes,a.content_type) IS DISTINCT FROM (p_sha256,p_file_name,p_size_bytes,p_content_type)
    THEN RAISE EXCEPTION 'ARTIFACT_CONFLICT' USING ERRCODE='PT409'; END IF;
  RETURN to_jsonb(a);
END $$;
CREATE FUNCTION public.qa_finish_automation_artifact(p_run_id uuid,p_execution_attempt_id uuid,p_kind text,p_sha256 text)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
DECLARE a public.qa_automation_run_artifacts; r public.qa_test_runs;
BEGIN
  SELECT * INTO r FROM public.qa_test_runs WHERE run_id=p_run_id FOR UPDATE;
  IF NOT public.qa_automation_valid_cap(p_run_id) THEN RAISE EXCEPTION 'UNAUTHORIZED_CALLBACK' USING ERRCODE='PT401'; END IF;
  IF r.execution_attempt_id IS DISTINCT FROM p_execution_attempt_id THEN RAISE EXCEPTION 'EXECUTION_CONFLICT' USING ERRCODE='PT409'; END IF;
  SELECT * INTO a FROM public.qa_automation_run_artifacts WHERE run_id=p_run_id AND kind=p_kind AND sha256=p_sha256;
  IF NOT FOUND OR NOT EXISTS(SELECT 1 FROM storage.objects WHERE bucket_id='qa-automation-artifacts' AND name=a.object_name
    AND metadata->>'size'=a.size_bytes::text) THEN RAISE EXCEPTION 'ARTIFACT_NOT_READY' USING ERRCODE='PT409'; END IF;
  UPDATE public.qa_automation_run_artifacts SET ready_at=coalesce(ready_at,clock_timestamp()) WHERE artifact_id=a.artifact_id RETURNING * INTO a;
  RETURN to_jsonb(a);
END $$;

INSERT INTO storage.buckets(id,name,public,file_size_limit) VALUES('qa-automation-artifacts','qa-automation-artifacts',false,5242880);
CREATE FUNCTION public.qa_automation_storage_allowed(p_name text,p_write boolean) RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path='' AS $$
  SELECT EXISTS(SELECT 1 FROM public.qa_automation_run_artifacts a JOIN public.qa_members m ON a.owner_id=m.user_id AND m.active
    WHERE a.object_name=p_name AND (
      (NOT p_write AND a.owner_id=(SELECT auth.uid()) AND a.ready_at IS NOT NULL AND storage.allow_any_operation(
        ARRAY['object.get_authenticated','object.get_authenticated_info','object.head_authenticated_info','object.info_authenticated']))
      OR (public.qa_automation_valid_cap(a.run_id) AND (
        (storage.allow_any_operation(ARRAY['object.upload']) AND a.ready_at IS NULL)
        OR (NOT p_write AND storage.allow_any_operation(ARRAY['object.get_authenticated','object.get_authenticated_info','object.head_authenticated_info','object.info_authenticated']))))))
$$;
CREATE POLICY qa_automation_result_select ON storage.objects FOR SELECT TO authenticated,anon
  USING(bucket_id='qa-automation-artifacts' AND public.qa_automation_storage_allowed(name,false));
CREATE POLICY qa_automation_result_insert ON storage.objects FOR INSERT TO anon
  WITH CHECK(bucket_id='qa-automation-artifacts' AND public.qa_automation_storage_allowed(name,true));
CREATE POLICY qa_automation_result_select_fence ON storage.objects AS RESTRICTIVE FOR SELECT TO authenticated,anon
  USING(bucket_id<>'qa-automation-artifacts' OR public.qa_automation_storage_allowed(name,false));
CREATE POLICY qa_automation_result_insert_fence ON storage.objects AS RESTRICTIVE FOR INSERT TO authenticated,anon
  WITH CHECK(bucket_id<>'qa-automation-artifacts' OR public.qa_automation_storage_allowed(name,true));
CREATE POLICY qa_automation_result_update_fence ON storage.objects AS RESTRICTIVE FOR UPDATE TO authenticated,anon
  USING(bucket_id<>'qa-automation-artifacts') WITH CHECK(bucket_id<>'qa-automation-artifacts');
CREATE POLICY qa_automation_result_delete_fence ON storage.objects AS RESTRICTIVE FOR DELETE TO authenticated,anon
  USING(bucket_id<>'qa-automation-artifacts');

CREATE FUNCTION public.qa_automation_source_allowed(p_bucket text,p_name text) RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path='' AS $$
  SELECT storage.allow_any_operation(ARRAY['object.get_authenticated','object.get_authenticated_info','object.head_authenticated_info','object.info_authenticated'])
    AND EXISTS(SELECT 1 FROM public.qa_automation_run_caps c JOIN public.qa_test_runs r USING(run_id,owner_id,execution_attempt_id)
      JOIN public.qa_members m ON m.user_id=c.owner_id AND m.active
      LEFT JOIN public.qa_artifact_versions v ON v.owner_id=r.owner_id AND v.version_id=r.version_id AND v.ready_at IS NOT NULL
      WHERE (SELECT auth.uid()) IS NULL AND c.secret_hash=public.qa_automation_cap_hash() AND c.expires_at>statement_timestamp()
        AND ((p_bucket='qa-testing-workbooks' AND r.source_kind='uploaded_xlsx' AND p_name=r.owner_id::text||'/sources/'||r.file_sha256||'.xlsx')
        OR (p_bucket='qa-deliverables' AND r.source_kind='job_version' AND p_name=v.object_name)))
$$;
CREATE POLICY qa_automation_source_select ON storage.objects FOR SELECT TO anon
  USING(bucket_id IN ('qa-testing-workbooks','qa-deliverables') AND public.qa_automation_source_allowed(bucket_id,name));
ALTER POLICY qa_testing_workbooks_select_fence ON storage.objects USING(bucket_id<>'qa-testing-workbooks'
  OR public.qa_owns_testing_workbook_path(name) OR public.qa_automation_source_allowed(bucket_id,name));
ALTER POLICY qa_storage_select_fence ON storage.objects USING(bucket_id<>'qa-deliverables' OR
  (storage.allow_any_operation(ARRAY['object.get_authenticated','object.get_authenticated_info','object.head_authenticated_info','object.info_authenticated','object.upload'])
    AND public.qa_storage_object_allowed(name,false)) OR public.qa_automation_source_allowed(bucket_id,name));

CREATE FUNCTION public.qa_link_automation_version(p_run_id uuid,p_version_id uuid) RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
BEGIN
  UPDATE public.qa_automation_run_artifacts a SET deliverable_version_id=v.version_id FROM public.qa_test_runs r,public.qa_artifact_versions v
    WHERE a.run_id=r.run_id AND r.run_id=p_run_id AND a.kind='updated_workbook' AND a.ready_at IS NOT NULL
    AND r.owner_id=public.qa_actor() AND r.source_kind='job_version' AND v.owner_id=r.owner_id
    AND v.deliverable_id=r.deliverable_id AND v.job_id=r.job_id AND v.version_id=p_version_id
    AND v.file_name=a.file_name AND v.size_bytes=a.size_bytes AND v.sha256=a.sha256 AND v.ready_at IS NOT NULL
    AND (a.deliverable_version_id IS NULL OR a.deliverable_version_id=v.version_id);
  IF NOT FOUND THEN RAISE EXCEPTION 'ARTIFACT_VERSION_CONFLICT' USING ERRCODE='PT409'; END IF;
END $$;

DO $$
DECLARE f regprocedure;
BEGIN
  FOR f IN SELECT p.oid::regprocedure FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace WHERE n.nspname='public'
    AND p.proname IN ('qa_automation_cap_hash','qa_automation_require_server','qa_create_automation_run','qa_bind_automation_run_cap',
    'qa_record_automation_dispatch_outcome','qa_prepare_automation_retry','qa_automation_valid_cap','qa_automation_machine_context',
    'qa_apply_automation_callback','qa_reserve_automation_artifact','qa_finish_automation_artifact','qa_automation_storage_allowed',
    'qa_automation_source_allowed','qa_link_automation_version')
  LOOP EXECUTE format('REVOKE ALL ON FUNCTION %s FROM PUBLIC, anon, authenticated',f); END LOOP;
END $$;
GRANT EXECUTE ON FUNCTION public.qa_create_automation_run(jsonb,jsonb,jsonb,text,uuid,text,text),
  public.qa_bind_automation_run_cap(uuid,uuid,text,timestamptz,text),public.qa_record_automation_dispatch_outcome(uuid,uuid,text,text,text),
  public.qa_prepare_automation_retry(uuid),public.qa_link_automation_version(uuid,uuid) TO authenticated;
GRANT EXECUTE ON FUNCTION public.qa_automation_machine_context(uuid),public.qa_apply_automation_callback(uuid,uuid,text,text,text,timestamptz,timestamptz,jsonb),
  public.qa_reserve_automation_artifact(uuid,uuid,text,text,integer,text,text),public.qa_finish_automation_artifact(uuid,uuid,text,text) TO anon;
GRANT EXECUTE ON FUNCTION public.qa_automation_storage_allowed(text,boolean),public.qa_automation_source_allowed(text,text) TO anon,authenticated;
-- Only a previously verified automation workbook qualifies for the larger revision.
ALTER TABLE public.qa_artifacts DROP CONSTRAINT qa_artifacts_size_bytes_check,
  ADD CHECK(size_bytes BETWEEN 1 AND CASE WHEN kind='test_case' AND lower(file_name) LIKE '%.xlsx' THEN 5242880 ELSE 3145728 END);
ALTER TABLE public.qa_artifact_versions DROP CONSTRAINT qa_artifact_versions_size_bytes_check,
  ADD CHECK(size_bytes BETWEEN 1 AND CASE WHEN lower(file_name) LIKE '%.xlsx' THEN 5242880 ELSE 3145728 END);
UPDATE storage.buckets SET file_size_limit=5242880 WHERE id='qa-deliverables';

CREATE OR REPLACE FUNCTION public.qa_reserve_artifact_revision(
  p_job uuid,
  p_execution uuid,
  p_item uuid,
  p_token_hash text,
  p_name text,
  p_size integer,
  p_sha text,
  p_document_status text DEFAULT 'draft',
  p_revision_note text DEFAULT '',
  p_expected_active_version integer DEFAULT NULL
) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE a public.qa_artifacts; v public.qa_artifact_versions; next_ver integer; new_id uuid; obj text;
BEGIN
  PERFORM public.qa_artifact_revision_item(p_job, p_execution, p_item, p_token_hash);
  SELECT * INTO a FROM public.qa_artifacts WHERE deliverable_id = p_item FOR UPDATE;
  IF a.ready_at IS NULL THEN RAISE EXCEPTION 'ARTIFACT_NOT_READY' USING ERRCODE = 'PT409'; END IF;
  IF p_name IS NULL OR p_name !~ '^[A-Za-z0-9][A-Za-z0-9_. -]{0,119}$'
    OR p_size IS NULL OR p_size NOT BETWEEN 1 AND 5242880
    OR (p_size>3145728 AND NOT EXISTS (
      SELECT 1 FROM public.qa_automation_run_artifacts result JOIN public.qa_test_runs r USING(run_id,owner_id)
      WHERE result.kind='updated_workbook' AND result.ready_at IS NOT NULL AND result.sha256=p_sha
        AND result.file_name=p_name AND result.size_bytes=p_size AND r.deliverable_id=p_item AND r.job_id=p_job
        AND p_revision_note='Automation run '||r.run_id::text))
    OR p_sha IS NULL OR p_sha !~ '^[0-9a-f]{64}$'
    OR p_document_status IS NULL OR p_document_status <> 'draft'
    OR p_revision_note IS NULL OR length(p_revision_note) > 500 THEN
    RAISE EXCEPTION 'INVALID_REQUEST' USING ERRCODE = 'PT400';
  END IF;

  -- Check identical already-ready version first: never duplicate and never reactivate a superseded version.
  SELECT * INTO v FROM public.qa_artifact_versions
    WHERE deliverable_id = p_item AND sha256 = p_sha AND file_name = p_name AND size_bytes = p_size AND ready_at IS NOT NULL
    ORDER BY version_number DESC LIMIT 1;
  IF FOUND THEN
    RETURN jsonb_build_object(
      'version', to_jsonb(v),
      'replay', true,
      'alreadyReady', true,
      'activeVersionId', a.active_version_id,
      'activeVersionNumber', a.active_version_number
    );
  END IF;

  -- Reuse an interrupted pending reservation for the exact same file.
  SELECT * INTO v FROM public.qa_artifact_versions
    WHERE deliverable_id = p_item AND sha256 = p_sha AND file_name = p_name AND size_bytes = p_size AND ready_at IS NULL
    ORDER BY version_number DESC LIMIT 1;
  IF FOUND THEN
    RETURN jsonb_build_object(
      'version', to_jsonb(v),
      'replay', false,
      'alreadyReady', false,
      'activeVersionId', a.active_version_id,
      'activeVersionNumber', a.active_version_number
    );
  END IF;

  IF p_expected_active_version IS NOT NULL AND a.active_version_number IS DISTINCT FROM p_expected_active_version THEN
    RAISE EXCEPTION 'ARTIFACT_VERSION_CONFLICT' USING ERRCODE = 'PT409';
  END IF;

  SELECT COALESCE(MAX(version_number), 0) + 1 INTO next_ver FROM public.qa_artifact_versions WHERE deliverable_id = p_item;
  new_id := gen_random_uuid();
  obj := a.owner_id::text || '/' || a.job_id::text || '/' || a.execution_id::text || '/' || a.deliverable_id::text || '/v/' || new_id::text;

  INSERT INTO public.qa_artifact_versions (
    version_id, deliverable_id, owner_id, job_id, execution_id,
    version_number, file_name, size_bytes, sha256,
    document_status, revision_note, object_name
  ) VALUES (
    new_id, a.deliverable_id, a.owner_id, a.job_id, a.execution_id,
    next_ver, p_name, p_size, p_sha,
    p_document_status, p_revision_note, obj
  ) RETURNING * INTO v;

  RETURN jsonb_build_object(
    'version', to_jsonb(v),
    'replay', false,
    'alreadyReady', false,
    'activeVersionId', a.active_version_id,
    'activeVersionNumber', a.active_version_number
  );
END; $$;
COMMIT;
