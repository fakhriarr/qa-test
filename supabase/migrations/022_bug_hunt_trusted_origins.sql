BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30s';

-- Additive. Depends only on objects from migrations <= 018 (qa_actor, qa_text_valid, qa_members,
-- qa_bug_hunt_* tables, qa_bug_hunt_public_url). No data is rewritten and no table is dropped.
-- Rollback is forward-fix: re-create the three functions with their 018 bodies, then DROP TABLE
-- public.qa_bug_hunt_trusted_origins (no foreign key points at it).

-- ---------------------------------------------------------------------------------------------
-- 1. Trusted staging origins. Exact origin only: no wildcard, port, path or http. Written only by
--    service_role/postgres (BYPASSRLS); clients have no grant and no policy.
-- ---------------------------------------------------------------------------------------------
CREATE TABLE public.qa_bug_hunt_trusted_origins (
  origin      text PRIMARY KEY
    CHECK (length(origin) <= 253 AND origin ~ '^https://([a-z0-9-]+[.])+[a-z][a-z0-9-]*$'),
  environment text NOT NULL DEFAULT 'staging' CHECK (environment = 'staging'),
  active      boolean NOT NULL DEFAULT true,
  note        text CHECK (length(note) <= 500),
  created_at  timestamptz NOT NULL DEFAULT clock_timestamp(),
  revoked_at  timestamptz,
  CHECK (active = (revoked_at IS NULL))
);
ALTER TABLE public.qa_bug_hunt_trusted_origins ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.qa_bug_hunt_trusted_origins FROM PUBLIC, anon, authenticated;

-- Revoke with UPDATE ... SET active=false, revoked_at=clock_timestamp(); the row is the audit trail.
CREATE FUNCTION public.qa_bug_hunt_trusted_origin_guard() RETURNS trigger
LANGUAGE plpgsql SET search_path = '' AS $$
BEGIN
  IF TG_OP = 'DELETE' OR NEW.origin IS DISTINCT FROM OLD.origin THEN
    RAISE EXCEPTION 'BUG_HUNT_IMMUTABLE' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER qa_bug_hunt_trusted_origin_guard BEFORE UPDATE OR DELETE ON public.qa_bug_hunt_trusted_origins
  FOR EACH ROW EXECUTE FUNCTION public.qa_bug_hunt_trusted_origin_guard();
REVOKE ALL ON FUNCTION public.qa_bug_hunt_trusted_origin_guard() FROM PUBLIC, anon, authenticated;

INSERT INTO public.qa_bug_hunt_trusted_origins(origin, environment, active, note)
  VALUES ('https://staging-bo.jogjacodinghouse.com', 'staging', true, 'seed 022');

-- ---------------------------------------------------------------------------------------------
-- 2. Helpers. run_authorization is the single source of truth for start and claim_dispatch.
-- ---------------------------------------------------------------------------------------------
CREATE FUNCTION public.qa_bug_hunt_origin_of(p_url text) RETURNS text
LANGUAGE sql IMMUTABLE SET search_path = '' AS $$
  SELECT substring(p_url from '^https://[^/]+')
$$;

-- Internal (never granted). Priority: legacy_snapshot > production > verified_staging > unverified.
-- The environment label can only LOWER permissions: dummy submit needs a registry-verified origin AND
-- the label 'staging'. Anything else (legacy snapshot, production, development/other label, unknown
-- origin) is read-only.
CREATE FUNCTION public.qa_bug_hunt_run_authorization(p_snapshot jsonb) RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = '' AS $$
DECLARE
  brief jsonb := p_snapshot->'brief';
  origin_value text := public.qa_bug_hunt_origin_of(brief->>'startUrl');
  environment_value text := brief->>'environmentId';
  submit boolean := coalesce(brief #>> '{options,submitDummyData}', 'false') = 'true';
  status_value text;
BEGIN
  IF p_snapshot->>'policyVersion' IS DISTINCT FROM 'bug-hunt-policy-v2' THEN
    status_value := 'legacy_snapshot';
  ELSIF environment_value = 'production' THEN
    status_value := 'production';
  ELSIF origin_value IS NOT NULL AND EXISTS (SELECT 1 FROM public.qa_bug_hunt_trusted_origins t
      WHERE t.origin = origin_value AND t.active AND t.revoked_at IS NULL) THEN
    status_value := 'verified_staging';
  ELSE
    status_value := 'unverified';
  END IF;
  RETURN jsonb_build_object('origin', origin_value, 'status', status_value, 'submitDummyData', submit,
    'environment', environment_value,
    'mode', CASE WHEN submit AND status_value = 'verified_staging' AND environment_value = 'staging'
      THEN 'staging_dummy_submit' ELSE 'readonly' END);
END $$;

-- Preflight for the UI. Exposes only {origin,status} for the caller-supplied URL; the table stays closed.
CREATE FUNCTION public.qa_bug_hunt_origin_status(p_url text) RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = '' AS $$
DECLARE o text; ok boolean;
BEGIN
  PERFORM public.qa_actor();
  IF p_url IS NULL OR length(p_url) > 2048 THEN RAISE EXCEPTION 'INVALID_REQUEST' USING ERRCODE = 'PT400'; END IF;
  o := public.qa_bug_hunt_origin_of(p_url);
  ok := o IS NOT NULL AND EXISTS (SELECT 1 FROM public.qa_bug_hunt_trusted_origins t
    WHERE t.origin = o AND t.active AND t.revoked_at IS NULL);
  RETURN jsonb_build_object('origin', o, 'status', CASE WHEN ok THEN 'verified_staging' ELSE 'unverified' END);
END $$;

REVOKE ALL ON FUNCTION public.qa_bug_hunt_origin_of(text), public.qa_bug_hunt_run_authorization(jsonb),
  public.qa_bug_hunt_origin_status(text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.qa_bug_hunt_origin_status(text) TO authenticated;

-- ---------------------------------------------------------------------------------------------
-- 3. validate_scope: six focus values and optional brief.options.submitDummyData. Trust is NOT
--    checked here: a draft may be saved even if its origin is later revoked.
-- ---------------------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.qa_bug_hunt_validate_scope(p_owner uuid, p_brief jsonb, p_targets jsonb)
RETURNS public.qa_bug_hunt_registry LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE
  approval public.qa_bug_hunt_registry;
  target jsonb;
  parent jsonb;
  target_url text;
  ids text[] := '{}';
  uuid_pattern constant text := '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$';
BEGIN
  IF jsonb_typeof(p_brief) IS DISTINCT FROM 'object' OR jsonb_typeof(p_targets) IS DISTINCT FROM 'array'
    OR octet_length(p_brief::text) + octet_length(p_targets::text) > 70000 THEN
    RAISE EXCEPTION 'INVALID_REQUEST' USING ERRCODE = 'PT400';
  END IF;
  IF NOT (p_brief ?& ARRAY['environmentId','startUrl','prohibitions','instructions','focus'])
    OR p_brief - ARRAY['environmentId','startUrl','prohibitions','instructions','focus','options'] <> '{}'::jsonb
    OR NOT public.qa_text_valid(p_brief->'environmentId',1,200)
    OR NOT public.qa_text_valid(p_brief->'startUrl',1,2048)
    OR jsonb_typeof(p_brief->'instructions') <> 'string' OR length(p_brief->>'instructions') > 2000
    OR jsonb_typeof(p_brief->'prohibitions') <> 'array' OR jsonb_typeof(p_brief->'focus') <> 'array' THEN
    RAISE EXCEPTION 'INVALID_REQUEST' USING ERRCODE = 'PT400';
  END IF;
  -- Optional; exactly {submitDummyData: boolean}. Absent is read as false.
  IF p_brief ? 'options' AND (
    jsonb_typeof(p_brief->'options') <> 'object'
    OR NOT ((p_brief->'options') ? 'submitDummyData')
    OR ((p_brief->'options') - 'submitDummyData') <> '{}'::jsonb
    OR jsonb_typeof((p_brief->'options')->'submitDummyData') <> 'boolean') THEN
    RAISE EXCEPTION 'INVALID_REQUEST' USING ERRCODE = 'PT400';
  END IF;
  IF jsonb_array_length(p_targets) > 100 OR jsonb_array_length(p_brief->'prohibitions') > 25
    OR EXISTS (SELECT 1 FROM jsonb_array_elements(p_brief->'prohibitions') v WHERE NOT public.qa_text_valid(v,1,2000))
    OR jsonb_array_length(p_brief->'focus') <> (SELECT count(DISTINCT value) FROM jsonb_array_elements(p_brief->'focus'))
    OR NOT (p_brief->'focus' <@ '["functional","visual","content","validation","data_consistency","passive_security"]'::jsonb) THEN
    RAISE EXCEPTION 'INVALID_REQUEST' USING ERRCODE = 'PT400';
  END IF;
  IF p_brief->>'environmentId' NOT IN ('development','staging','production','other')
    OR NOT public.qa_bug_hunt_public_url(p_brief->>'startUrl') THEN
    RAISE EXCEPTION 'SCOPE_DENIED' USING ERRCODE = 'PT422';
  END IF;
  -- Keep the 017 composite return type for compatibility; no registry lookup or approval is required.
  approval.origin := substring(p_brief->>'startUrl' from '^https://[^/]+');
  approval.allowed_urls := ARRAY[p_brief->>'startUrl'];
  FOR target IN SELECT value FROM jsonb_array_elements(p_targets) LOOP
    IF jsonb_typeof(target) <> 'object'
      OR NOT (target ?& ARRAY['id','kind','parentId','label','url','locator','source','selected'])
      OR target - ARRAY['id','kind','parentId','label','url','locator','source','selected'] <> '{}'::jsonb
      OR NOT public.qa_text_valid(target->'id',36,36) OR target->>'id' !~ uuid_pattern
      OR NOT public.qa_text_valid(target->'kind',1,32) OR target->>'kind' NOT IN ('page','anchor','section','popup_trigger')
      OR NOT public.qa_text_valid(target->'source',1,10) OR target->>'source' NOT IN ('scan','manual')
      OR NOT public.qa_text_valid(target->'label',1,200)
      OR NOT public.qa_text_valid(target->'url',1,2048)
      OR NOT (target->'locator' = 'null'::jsonb OR public.qa_text_valid(target->'locator',1,500))
      OR jsonb_typeof(target->'selected') <> 'boolean' OR target->>'id' = ANY(ids) THEN
      RAISE EXCEPTION 'INVALID_REQUEST' USING ERRCODE = 'PT400';
    END IF;
    ids := array_append(ids, target->>'id');
    target_url := split_part(target->>'url','#',1);
    IF (NOT public.qa_bug_hunt_public_url(target_url) OR substring(target_url from '^https://[^/]+') IS DISTINCT FROM approval.origin) OR target->>'url' ~ '[[:space:][:cntrl:]]' THEN
      RAISE EXCEPTION 'SCOPE_DENIED' USING ERRCODE = 'PT422';
    END IF;
    IF target->>'kind' = 'page' THEN
      IF target->'parentId' <> 'null'::jsonb OR target->>'url' <> target_url THEN
        RAISE EXCEPTION 'INVALID_TARGETS' USING ERRCODE = 'PT422';
      END IF;
    ELSE
      SELECT value INTO parent FROM jsonb_array_elements(p_targets)
        WHERE value->>'id' = target->>'parentId' AND value->>'kind' = 'page';
      IF NOT FOUND OR NOT public.qa_text_valid(target->'parentId',36,36)
        OR parent->>'url' IS DISTINCT FROM target_url
        OR (target->>'kind' = 'anchor' AND length(split_part(target->>'url','#',2)) = 0)
        OR (target->>'kind' <> 'anchor' AND target->>'url' <> target_url) THEN
        RAISE EXCEPTION 'INVALID_TARGETS' USING ERRCODE = 'PT422';
      END IF;
    END IF;
  END LOOP;
  RETURN approval;
END $$;

-- ---------------------------------------------------------------------------------------------
-- 4. start: new snapshots are policy v2. A dummy-submit request that is not authorized is refused
--    BEFORE any snapshot/run row exists. The replay path (existing run for the key) is unchanged.
-- ---------------------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.qa_bug_hunt_start(p_id uuid, p_revision integer, p_key uuid)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE
  u uuid := public.qa_actor();
  d public.qa_bug_hunt_drafts;
  approval public.qa_bug_hunt_registry;
  snap public.qa_bug_hunt_snapshots;
  run public.qa_bug_hunt_runs;
  chosen jsonb;
  snapshot_id_new uuid := pg_catalog.gen_random_uuid();
  replay boolean := false;
  auth jsonb;
BEGIN
  IF p_id IS NULL OR p_revision IS NULL OR p_revision < 1 OR p_key IS NULL
    OR p_key::text !~ '^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$' THEN
    RAISE EXCEPTION 'INVALID_REQUEST' USING ERRCODE = 'PT400';
  END IF;
  PERFORM pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(u::text || ':bug-hunt:' || p_key::text,0));
  SELECT * INTO d FROM public.qa_bug_hunt_drafts WHERE draft_id=p_id AND owner_id=u FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'NOT_FOUND' USING ERRCODE = 'PT404'; END IF;
  SELECT * INTO run FROM public.qa_bug_hunt_runs WHERE owner_id=u AND idempotency_key=p_key;
  IF FOUND THEN
    SELECT * INTO STRICT snap FROM public.qa_bug_hunt_snapshots s WHERE s.owner_id=u AND s.snapshot_id=run.snapshot_id;
    IF snap.draft_id <> p_id OR snap.draft_revision <> p_revision THEN
      RAISE EXCEPTION 'IDEMPOTENCY_CONFLICT' USING ERRCODE = 'PT409';
    END IF;
    replay := true;
  ELSE
    IF d.revision <> p_revision THEN RAISE EXCEPTION 'REVISION_CONFLICT' USING ERRCODE = 'PT409'; END IF;
    approval := public.qa_bug_hunt_validate_scope(u,d.brief,d.targets);
    SELECT coalesce(jsonb_agg(t ORDER BY ord), '[]'::jsonb) INTO chosen
      FROM jsonb_array_elements(d.targets) WITH ORDINALITY AS items(t,ord) WHERE t->'selected' = 'true'::jsonb;
    IF jsonb_array_length(chosen)=0 OR jsonb_array_length(d.brief->'focus')=0 THEN
      RAISE EXCEPTION 'EMPTY_SCOPE' USING ERRCODE = 'PT422';
    END IF;
    PERFORM public.qa_bug_hunt_validate_scope(u,d.brief,chosen);
    auth := public.qa_bug_hunt_run_authorization(jsonb_build_object('policyVersion','bug-hunt-policy-v2','brief',d.brief));
    IF (auth->>'submitDummyData')::boolean AND auth->>'mode' <> 'staging_dummy_submit' THEN
      RAISE EXCEPTION 'ORIGIN_NOT_TRUSTED' USING ERRCODE = 'PT422';
    END IF;
    INSERT INTO public.qa_bug_hunt_snapshots(snapshot_id,owner_id,draft_id,draft_revision,snapshot)
      VALUES (snapshot_id_new,u,p_id,p_revision,jsonb_build_object(
        'snapshotId',snapshot_id_new,'draftId',p_id,'revision',p_revision,'createdAt',clock_timestamp(),
        'brief',d.brief,'targets',chosen,'policyVersion','bug-hunt-policy-v2',
        'authorization',jsonb_build_object('origin',approval.origin,
          'originCheck',jsonb_build_object('status',auth->>'status','source','server_registry','checkedAt',clock_timestamp()))))
      RETURNING * INTO snap;
    INSERT INTO public.qa_bug_hunt_runs(owner_id,snapshot_id,idempotency_key)
      VALUES (u,snap.snapshot_id,p_key) RETURNING * INTO run;
  END IF;
  RETURN jsonb_build_object('runId',run.run_id,'status',run.status,'snapshotId',snap.snapshot_id,'snapshotHash',snap.sha256,'replay',replay);
END $$;

-- ---------------------------------------------------------------------------------------------
-- 5. claim_dispatch (dispatch, retry and reconcile all pass here). Same signature as 018. Trust is
--    re-read from the registry after the replay and in-progress guards and BEFORE any attempt or run
--    update, so a refusal leaves state untouched. Read-only runs never hit the refusal branch.
-- ---------------------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.qa_bug_hunt_claim_dispatch(p_run_id uuid,p_callback_token_hash text,p_storage_cap_hash text,
  p_retry boolean DEFAULT false,p_reconcile boolean DEFAULT false)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE u uuid := public.qa_actor(); r public.qa_bug_hunt_runs; a public.qa_bug_hunt_dispatch_attempts;
  s public.qa_bug_hunt_snapshots; auth jsonb; checked_at timestamptz;
BEGIN
  IF p_callback_token_hash IS NULL OR p_callback_token_hash !~ '^[0-9a-f]{64}$' OR p_storage_cap_hash IS NULL
    OR p_storage_cap_hash !~ '^[0-9a-f]{64}$' OR p_retry IS NULL OR p_reconcile IS NULL OR (p_retry AND p_reconcile) THEN
    RAISE EXCEPTION 'INVALID_REQUEST' USING ERRCODE='PT400';
  END IF;
  SELECT * INTO r FROM public.qa_bug_hunt_runs WHERE run_id=p_run_id AND owner_id=u FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'NOT_FOUND' USING ERRCODE='PT404'; END IF;
  IF r.callback_token_hash IS NOT NULL AND (r.callback_token_hash <> p_callback_token_hash OR NOT EXISTS (
    SELECT 1 FROM public.qa_bug_hunt_artifact_caps WHERE run_id=r.run_id AND secret_hash=p_storage_cap_hash)) THEN
    RAISE EXCEPTION 'IDEMPOTENCY_CONFLICT' USING ERRCODE='PT409';
  END IF;
  IF r.status IN ('running','report_pending','ready','failed') OR (r.delivery_status='accepted' AND NOT p_reconcile) THEN
    RETURN jsonb_build_object('replay',true,'attemptId',NULL,'status',r.status,'deliveryStatus',r.delivery_status);
  END IF;
  IF r.lease_expires_at > clock_timestamp() THEN RAISE EXCEPTION 'DISPATCH_IN_PROGRESS' USING ERRCODE='PT409'; END IF;
  IF (r.delivery_status IN ('sending','unknown') AND NOT p_reconcile) OR
    (r.delivery_status='failed' AND NOT p_retry) OR
    (r.delivery_status='not_sent' AND (p_retry OR p_reconcile)) THEN
    RAISE EXCEPTION 'ACTION_NOT_ALLOWED' USING ERRCODE='PT409';
  END IF;
  SELECT * INTO STRICT s FROM public.qa_bug_hunt_snapshots WHERE owner_id=u AND snapshot_id=r.snapshot_id;
  auth := public.qa_bug_hunt_run_authorization(s.snapshot);
  checked_at := clock_timestamp();
  IF (auth->>'submitDummyData')::boolean AND auth->>'mode' <> 'staging_dummy_submit' THEN
    RAISE EXCEPTION 'ORIGIN_NOT_TRUSTED' USING ERRCODE='PT422';
  END IF;
  IF r.active_attempt_id IS NOT NULL THEN
    UPDATE public.qa_bug_hunt_dispatch_attempts SET outcome='unknown',finished_at=clock_timestamp(),error_code='LEASE_EXPIRED'
      WHERE attempt_id=r.active_attempt_id AND finished_at IS NULL;
  END IF;
  INSERT INTO public.qa_bug_hunt_dispatch_attempts(owner_id,run_id) VALUES(u,r.run_id) RETURNING * INTO a;
  INSERT INTO public.qa_bug_hunt_artifact_caps(run_id,owner_id,secret_hash) VALUES(r.run_id,u,p_storage_cap_hash)
    ON CONFLICT(run_id) DO NOTHING;
  UPDATE public.qa_bug_hunt_runs SET delivery_status='sending',active_attempt_id=a.attempt_id,
    lease_expires_at=a.lease_expires_at,callback_token_hash=p_callback_token_hash,
    last_error=NULL,version=version+1,updated_at=clock_timestamp() WHERE run_id=r.run_id;
  RETURN jsonb_build_object('replay',false,'attemptId',a.attempt_id,'status',r.status,'deliveryStatus','sending',
    'authorization',jsonb_build_object('mode',auth->>'mode','origin',auth->>'origin',
      'originCheck',jsonb_build_object('status',auth->>'status','source','server_registry','checkedAt',checked_at)));
END $$;

COMMIT;
