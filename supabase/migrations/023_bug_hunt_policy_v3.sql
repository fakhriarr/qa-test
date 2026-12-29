BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30s';

-- Policy v3: sending forms with test data no longer needs a per-run opt-in or a trusted-origin registry.
-- Non-production environments (development/staging/other) default to dummy submit; production is always
-- read-only, and any snapshot that is not policy v3 stays read-only. The claim cannot raise permission.
--
-- Scope of this migration: replace the four functions added/changed by 022, reject the removed `options`
-- field on new briefs, and strip `options` from rows written under v2 so strict parsing keeps working.
-- No table or user data is dropped. public.qa_bug_hunt_trusted_origins (022) is kept for audit and is no
-- longer read by any function.
-- Rollback is forward-fix: re-run the 022 bodies for these functions (validate_scope, start, claim_dispatch,
-- run_authorization). The `options` strip is not reverted.

COMMENT ON TABLE public.qa_bug_hunt_trusted_origins IS
  'DEPRECATED in bug-hunt-policy-v3 (migration 023): kept for audit only, never read for authorization.';

-- ---------------------------------------------------------------------------------------------
-- 1. One-time data cleanup: v2 stored `brief.options.submitDummyData`; v3 briefs never carry it.
--    Snapshots are immutable by trigger, so the trigger is disabled for this statement only; the
--    whole migration runs in one transaction, so a failure restores both rows and trigger state.
-- ---------------------------------------------------------------------------------------------
ALTER TABLE public.qa_bug_hunt_snapshots DISABLE TRIGGER qa_bug_hunt_snapshot_immutable;
UPDATE public.qa_bug_hunt_snapshots
  SET snapshot = jsonb_set(snapshot, '{brief}', (snapshot->'brief') - 'options')
  WHERE jsonb_typeof(snapshot->'brief') = 'object' AND snapshot->'brief' ? 'options';
ALTER TABLE public.qa_bug_hunt_snapshots ENABLE TRIGGER qa_bug_hunt_snapshot_immutable;
UPDATE public.qa_bug_hunt_drafts SET brief = brief - 'options' WHERE brief ? 'options';

-- ---------------------------------------------------------------------------------------------
-- 2. run_authorization: single source of truth for start and claim_dispatch. The environment label can
--    only lower permission (production is read-only); a legacy snapshot (not v3) is always read-only.
-- ---------------------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.qa_bug_hunt_run_authorization(p_snapshot jsonb) RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = '' AS $$
DECLARE
  brief jsonb := p_snapshot->'brief';
  origin_value text := substring(brief->>'startUrl' from '^https://[^/]+');
  environment_value text := brief->>'environmentId';
BEGIN
  RETURN jsonb_build_object('origin', origin_value, 'environment', environment_value,
    'mode', CASE WHEN p_snapshot->>'policyVersion' = 'bug-hunt-policy-v3'
      AND environment_value IN ('development','staging','other') THEN 'dummy_submit' ELSE 'readonly' END);
END $$;
REVOKE ALL ON FUNCTION public.qa_bug_hunt_run_authorization(jsonb) FROM PUBLIC, anon, authenticated;

-- ---------------------------------------------------------------------------------------------
-- 3. validate_scope: same as 022 but `options` is no longer an accepted key. A brief that still sends
--    it is rejected with INVALID_REQUEST instead of being silently ignored, so an old client cannot
--    believe the flag still controls permission.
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
    OR p_brief - ARRAY['environmentId','startUrl','prohibitions','instructions','focus'] <> '{}'::jsonb
    OR NOT public.qa_text_valid(p_brief->'environmentId',1,200)
    OR NOT public.qa_text_valid(p_brief->'startUrl',1,2048)
    OR jsonb_typeof(p_brief->'instructions') <> 'string' OR length(p_brief->>'instructions') > 2000
    OR jsonb_typeof(p_brief->'prohibitions') <> 'array' OR jsonb_typeof(p_brief->'focus') <> 'array' THEN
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
-- 4. start: new snapshots are policy v3. The stored authorization is an audit record only; the
--    dispatch claim recomputes it. No origin check happens here, so no start is refused for its origin.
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
    auth := public.qa_bug_hunt_run_authorization(jsonb_build_object('policyVersion','bug-hunt-policy-v3','brief',d.brief));
    INSERT INTO public.qa_bug_hunt_snapshots(snapshot_id,owner_id,draft_id,draft_revision,snapshot)
      VALUES (snapshot_id_new,u,p_id,p_revision,jsonb_build_object(
        'snapshotId',snapshot_id_new,'draftId',p_id,'revision',p_revision,'createdAt',clock_timestamp(),
        'brief',d.brief,'targets',chosen,'policyVersion','bug-hunt-policy-v3',
        'authorization',jsonb_build_object('mode',auth->>'mode','origin',approval.origin)))
      RETURNING * INTO snap;
    INSERT INTO public.qa_bug_hunt_runs(owner_id,snapshot_id,idempotency_key)
      VALUES (u,snap.snapshot_id,p_key) RETURNING * INTO run;
  END IF;
  RETURN jsonb_build_object('runId',run.run_id,'status',run.status,'snapshotId',snap.snapshot_id,'snapshotHash',snap.sha256,'replay',replay);
END $$;

-- ---------------------------------------------------------------------------------------------
-- 5. claim_dispatch (dispatch, retry and reconcile all pass here). Same signature as 018/022. The
--    mode is recomputed from the stored snapshot under the run lock; a legacy snapshot yields
--    read-only. There is no origin refusal and no attempt/run update before this point.
-- ---------------------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.qa_bug_hunt_claim_dispatch(p_run_id uuid,p_callback_token_hash text,p_storage_cap_hash text,
  p_retry boolean DEFAULT false,p_reconcile boolean DEFAULT false)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE u uuid := public.qa_actor(); r public.qa_bug_hunt_runs; a public.qa_bug_hunt_dispatch_attempts;
  s public.qa_bug_hunt_snapshots; auth jsonb;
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
    'authorization',jsonb_build_object('mode',auth->>'mode','origin',auth->>'origin'));
END $$;

COMMIT;
