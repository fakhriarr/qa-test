BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30s';

-- Expand only: retain 017 registry, drafts, snapshots and legacy artifacts.
ALTER TABLE public.qa_bug_hunt_runs DROP CONSTRAINT qa_bug_hunt_runs_status_check;
ALTER TABLE public.qa_bug_hunt_runs
  ADD CONSTRAINT qa_bug_hunt_runs_status_check CHECK (status IN ('scope_locked','dispatched','running','report_pending','ready','failed')),
  ADD COLUMN delivery_status text NOT NULL DEFAULT 'not_sent' CHECK (delivery_status IN ('not_sent','sending','accepted','failed','unknown')),
  ADD COLUMN active_attempt_id uuid,
  ADD COLUMN lease_expires_at timestamptz,
  ADD COLUMN callback_token_hash text CHECK (callback_token_hash ~ '^[0-9a-f]{64}$'),
  ADD COLUMN last_sequence smallint NOT NULL DEFAULT 0 CHECK (last_sequence BETWEEN 0 AND 2),
  ADD COLUMN result jsonb CHECK (jsonb_typeof(result) = 'object'),
  ADD COLUMN last_error jsonb CHECK (jsonb_typeof(last_error) = 'object'),
  ADD COLUMN version bigint NOT NULL DEFAULT 1 CHECK (version > 0),
  ADD COLUMN updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  ADD CONSTRAINT qa_bug_hunt_lease_pair CHECK ((active_attempt_id IS NULL) = (lease_expires_at IS NULL));
CREATE INDEX qa_bug_hunt_runs_history ON public.qa_bug_hunt_runs(owner_id,created_at DESC,run_id DESC);
CREATE TABLE public.qa_bug_hunt_dispatch_attempts (
  attempt_id uuid PRIMARY KEY DEFAULT pg_catalog.gen_random_uuid(),
  owner_id uuid NOT NULL, run_id uuid NOT NULL,
  outcome text NOT NULL DEFAULT 'sending' CHECK (outcome IN ('sending','accepted','rejected','unknown')),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  lease_expires_at timestamptz NOT NULL DEFAULT clock_timestamp() + interval '30 seconds',
  finished_at timestamptz, error_code text, error_message text,
  FOREIGN KEY(owner_id,run_id) REFERENCES public.qa_bug_hunt_runs(owner_id,run_id),
  UNIQUE(owner_id,run_id,attempt_id)
);
ALTER TABLE public.qa_bug_hunt_runs ADD CONSTRAINT qa_bug_hunt_active_attempt_fk
  FOREIGN KEY(owner_id,run_id,active_attempt_id) REFERENCES public.qa_bug_hunt_dispatch_attempts(owner_id,run_id,attempt_id);
CREATE INDEX qa_bug_hunt_attempts_run ON public.qa_bug_hunt_dispatch_attempts(run_id,created_at);
CREATE TABLE public.qa_bug_hunt_callback_receipts (
  event_id uuid PRIMARY KEY, run_id uuid NOT NULL REFERENCES public.qa_bug_hunt_runs(run_id),
  owner_id uuid NOT NULL, sequence smallint NOT NULL CHECK (sequence BETWEEN 1 AND 2),
  fingerprint text NOT NULL CHECK (fingerprint ~ '^[0-9a-f]{64}$'), applied boolean NOT NULL,
  received_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  FOREIGN KEY(owner_id,run_id) REFERENCES public.qa_bug_hunt_runs(owner_id,run_id)
);
CREATE INDEX qa_bug_hunt_receipts_run ON public.qa_bug_hunt_callback_receipts(run_id);
CREATE TABLE public.qa_bug_hunt_artifact_caps (
  run_id uuid PRIMARY KEY, owner_id uuid NOT NULL, secret_hash text NOT NULL CHECK (secret_hash ~ '^[0-9a-f]{64}$'),
  FOREIGN KEY(owner_id,run_id) REFERENCES public.qa_bug_hunt_runs(owner_id,run_id)
);
ALTER TABLE public.qa_bug_hunt_dispatch_attempts ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.qa_bug_hunt_callback_receipts ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.qa_bug_hunt_artifact_caps ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.qa_bug_hunt_dispatch_attempts, public.qa_bug_hunt_callback_receipts,
  public.qa_bug_hunt_artifact_caps FROM PUBLIC, anon, authenticated;
GRANT SELECT ON public.qa_bug_hunt_dispatch_attempts,public.qa_bug_hunt_callback_receipts TO authenticated;
CREATE POLICY qa_bug_hunt_attempts_read ON public.qa_bug_hunt_dispatch_attempts FOR SELECT TO authenticated
  USING (owner_id = (SELECT auth.uid()) AND EXISTS (SELECT 1 FROM public.qa_members WHERE user_id = (SELECT auth.uid()) AND active));
CREATE POLICY qa_bug_hunt_receipts_read ON public.qa_bug_hunt_callback_receipts FOR SELECT TO authenticated
  USING (owner_id = (SELECT auth.uid()) AND EXISTS (SELECT 1 FROM public.qa_members WHERE user_id = (SELECT auth.uid()) AND active));
ALTER TABLE public.qa_bug_hunt_artifacts ADD COLUMN ready_at timestamptz,
  ADD COLUMN object_name text GENERATED ALWAYS AS (owner_id::text || '/' || run_id::text || '/report.xlsx') STORED UNIQUE;
CREATE FUNCTION public.qa_bug_hunt_artifact_transition() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
BEGIN
  IF OLD.ready_at IS NOT NULL OR NEW.ready_at IS NULL OR
    (to_jsonb(NEW) - ARRAY['ready_at','object_name']) IS DISTINCT FROM (to_jsonb(OLD) - ARRAY['ready_at','object_name']) THEN
    RAISE EXCEPTION 'BUG_HUNT_IMMUTABLE' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END $$;
DROP TRIGGER qa_bug_hunt_artifact_immutable ON public.qa_bug_hunt_artifacts;
CREATE TRIGGER qa_bug_hunt_artifact_immutable BEFORE UPDATE ON public.qa_bug_hunt_artifacts
  FOR EACH ROW EXECUTE FUNCTION public.qa_bug_hunt_artifact_transition();
INSERT INTO storage.buckets(id,name,public,file_size_limit,allowed_mime_types)
 VALUES ('qa-bug-hunt-reports','qa-bug-hunt-reports',false,3145728,
   ARRAY['application/vnd.openxmlformats-officedocument.spreadsheetml.sheet']);

CREATE FUNCTION public.qa_bug_hunt_public_url(p_url text) RETURNS boolean
LANGUAGE sql IMMUTABLE SECURITY DEFINER SET search_path = '' AS $$
  SELECT coalesce(length(p_url) <= 2048 AND
    p_url ~ '^https://([a-z0-9-]+[.])+[a-z][a-z0-9-]*/[^?#[:space:][:cntrl:]]*$' AND
    p_url !~ '^https://[^/]+[.](local|localhost|internal|test|invalid|example|onion|home|lan)/' AND
    p_url !~ '^https://[^/]+//' AND position(chr(92) in p_url) = 0, false)
$$;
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
    OR NOT (p_brief->'focus' <@ '["functional","visual","content"]'::jsonb) THEN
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

CREATE OR REPLACE FUNCTION public.qa_bug_hunt_scan_scope(p_id uuid,p_revision integer)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE u uuid := public.qa_actor(); d public.qa_bug_hunt_drafts; a public.qa_bug_hunt_registry;
BEGIN
  SELECT * INTO d FROM public.qa_bug_hunt_drafts WHERE draft_id=p_id AND owner_id=u FOR SHARE;
  IF NOT FOUND THEN RAISE EXCEPTION 'NOT_FOUND' USING ERRCODE = 'PT404'; END IF;
  IF d.revision IS DISTINCT FROM p_revision THEN RAISE EXCEPTION 'REVISION_CONFLICT' USING ERRCODE = 'PT409'; END IF;
  a := public.qa_bug_hunt_validate_scope(u,d.brief,d.targets);
  RETURN jsonb_build_object('revision',d.revision,'origin',a.origin,'startUrl',d.brief->>'startUrl');
END $$;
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
    INSERT INTO public.qa_bug_hunt_snapshots(snapshot_id,owner_id,draft_id,draft_revision,snapshot)
      VALUES (snapshot_id_new,u,p_id,p_revision,jsonb_build_object(
        'snapshotId',snapshot_id_new,'draftId',p_id,'revision',p_revision,'createdAt',clock_timestamp(),
        'brief',d.brief,'targets',chosen,'policyVersion','open-readonly-v1',
        'authorization',jsonb_build_object('origin',approval.origin)))
      RETURNING * INTO snap;
    INSERT INTO public.qa_bug_hunt_runs(owner_id,snapshot_id,idempotency_key)
      VALUES (u,snap.snapshot_id,p_key) RETURNING * INTO run;
  END IF;
  RETURN jsonb_build_object('runId',run.run_id,'status',run.status,'snapshotId',snap.snapshot_id,'snapshotHash',snap.sha256,'replay',replay);
END $$;

CREATE FUNCTION public.qa_bug_hunt_claim_dispatch(p_run_id uuid,p_callback_token_hash text,p_storage_cap_hash text,
  p_retry boolean DEFAULT false,p_reconcile boolean DEFAULT false)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE u uuid := public.qa_actor(); r public.qa_bug_hunt_runs; a public.qa_bug_hunt_dispatch_attempts;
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
  RETURN jsonb_build_object('replay',false,'attemptId',a.attempt_id,'status',r.status,'deliveryStatus','sending');
END $$;

CREATE FUNCTION public.qa_bug_hunt_record_webhook_outcome(p_run_id uuid,p_attempt_id uuid,p_outcome text,
  p_error_code text DEFAULT NULL,p_error_message text DEFAULT NULL)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE u uuid := public.qa_actor(); r public.qa_bug_hunt_runs; a public.qa_bug_hunt_dispatch_attempts;
BEGIN
  IF p_outcome IS NULL OR p_outcome NOT IN ('accepted','rejected','unknown') OR length(p_error_code)>100 OR length(p_error_message)>2000 THEN
    RAISE EXCEPTION 'INVALID_REQUEST' USING ERRCODE='PT400'; END IF;
  SELECT * INTO r FROM public.qa_bug_hunt_runs WHERE run_id=p_run_id AND owner_id=u FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'NOT_FOUND' USING ERRCODE='PT404'; END IF;
  SELECT * INTO a FROM public.qa_bug_hunt_dispatch_attempts WHERE run_id=r.run_id AND attempt_id=p_attempt_id;
  IF NOT FOUND THEN RAISE EXCEPTION 'ATTEMPT_NOT_FOUND' USING ERRCODE='PT404'; END IF;
  IF a.finished_at IS NOT NULL THEN
    IF a.outcome <> p_outcome THEN RAISE EXCEPTION 'EVENT_CONFLICT' USING ERRCODE='PT409'; END IF;
  ELSE
    UPDATE public.qa_bug_hunt_dispatch_attempts SET outcome=p_outcome,finished_at=clock_timestamp(),
      error_code=p_error_code,error_message=p_error_message WHERE attempt_id=p_attempt_id;
    IF r.active_attempt_id=p_attempt_id THEN
      UPDATE public.qa_bug_hunt_runs SET active_attempt_id=NULL,lease_expires_at=NULL,
        delivery_status=CASE WHEN last_sequence>0 THEN 'accepted' WHEN p_outcome='rejected' THEN 'failed' ELSE p_outcome END,
        status=CASE WHEN last_sequence=0 AND p_outcome='accepted' THEN 'dispatched' ELSE status END,
        last_error=CASE WHEN last_sequence>0 OR p_outcome='accepted' THEN last_error ELSE
          jsonb_build_object('code',coalesce(p_error_code,'WEBHOOK_UNKNOWN'),'message',coalesce(p_error_message,'Pengiriman belum terkonfirmasi. Rekonsiliasi run yang sama.')) END,
        version=version+1,updated_at=clock_timestamp() WHERE run_id=r.run_id RETURNING * INTO r;
    END IF;
  END IF;
  RETURN jsonb_build_object('runId',r.run_id,'status',r.status,'deliveryStatus',r.delivery_status,'replay',a.finished_at IS NOT NULL);
END $$;

CREATE FUNCTION public.qa_apply_bug_hunt_callback(p_callback_token text,p_event jsonb)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE r public.qa_bug_hunt_runs; s public.qa_bug_hunt_snapshots; receipt public.qa_bug_hunt_callback_receipts;
  fp text; seq integer; result_value jsonb; item jsonb; applied boolean := false;
BEGIN
  IF p_callback_token IS NULL OR p_callback_token !~ '^[0-9a-f]{64}$' OR jsonb_typeof(p_event) IS DISTINCT FROM 'object'
    OR octet_length(p_event::text)>70000 OR p_event->'schemaVersion' IS DISTINCT FROM '2'::jsonb
    OR coalesce(p_event->>'eventId','') !~ '^[0-9a-f-]{36}$' OR coalesce(p_event->>'runId','') !~ '^[0-9a-f-]{36}$'
    OR coalesce(p_event->>'snapshotId','') !~ '^[0-9a-f-]{36}$'
    OR NOT (p_event ?& ARRAY['schemaVersion','eventId','runId','snapshotId','sequence','status'])
    OR NOT coalesce(((p_event->'sequence'='1'::jsonb AND p_event->>'status'='running'
      AND p_event - ARRAY['schemaVersion','eventId','runId','snapshotId','sequence','status']='{}'::jsonb)
      OR (p_event->'sequence'='2'::jsonb AND p_event->>'status'='result_submitted' AND p_event ? 'result'
        AND p_event - ARRAY['schemaVersion','eventId','runId','snapshotId','sequence','status','result']='{}'::jsonb)
      OR (p_event->'sequence'='2'::jsonb AND p_event->>'status'='failed' AND p_event ? 'error'
        AND p_event - ARRAY['schemaVersion','eventId','runId','snapshotId','sequence','status','error']='{}'::jsonb)),false) THEN
    RAISE EXCEPTION 'INVALID_CALLBACK' USING ERRCODE='PT400'; END IF;
  PERFORM pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('bug-hunt-event:' || (p_event->>'eventId'),0));
  SELECT * INTO r FROM public.qa_bug_hunt_runs WHERE run_id=(p_event->>'runId')::uuid FOR UPDATE;
  IF NOT FOUND OR r.callback_token_hash IS DISTINCT FROM encode(sha256(convert_to(p_callback_token,'UTF8')),'hex')
    OR NOT EXISTS(SELECT 1 FROM public.qa_members WHERE user_id=r.owner_id AND active) THEN
    RAISE EXCEPTION 'UNAUTHORIZED_CALLBACK' USING ERRCODE='PT401'; END IF;
  IF r.snapshot_id IS DISTINCT FROM (p_event->>'snapshotId')::uuid THEN
    RAISE EXCEPTION 'INVALID_CALLBACK' USING ERRCODE='PT400'; END IF;
  fp := public.qa_fingerprint(p_event); seq := (p_event->>'sequence')::integer;
  SELECT * INTO receipt FROM public.qa_bug_hunt_callback_receipts WHERE event_id=(p_event->>'eventId')::uuid;
  IF FOUND THEN
    IF receipt.fingerprint <> fp OR receipt.run_id <> r.run_id THEN RAISE EXCEPTION 'EVENT_CONFLICT' USING ERRCODE='PT409'; END IF;
    RETURN jsonb_build_object('runId',r.run_id,'status',r.status,'replay',true,'applied',receipt.applied);
  END IF;
  IF seq=2 AND r.last_sequence=2 THEN RAISE EXCEPTION 'TERMINAL_CONFLICT' USING ERRCODE='PT409'; END IF;
  SELECT * INTO STRICT s FROM public.qa_bug_hunt_snapshots WHERE snapshot_id=r.snapshot_id;
  IF p_event->>'status'='result_submitted' THEN
    result_value := p_event->'result';
    IF jsonb_typeof(result_value) IS DISTINCT FROM 'object'
      OR NOT (result_value ?& ARRAY['targets','needsConfirmation','nextRunSuggestions','verifiedBugCount','verifiedBugs','summaryMessage'])
      OR result_value - ARRAY['targets','needsConfirmation','nextRunSuggestions','verifiedBugCount','verifiedBugs','summaryMessage'] <> '{}'::jsonb
      OR jsonb_typeof(result_value->'verifiedBugCount') IS DISTINCT FROM 'number'
      OR coalesce(result_value->>'verifiedBugCount','') !~ '^(0|[1-9][0-9]{0,2})$'
      OR (result_value->>'verifiedBugCount')::integer>500
      OR jsonb_typeof(result_value->'targets') IS DISTINCT FROM 'array'
      OR jsonb_typeof(result_value->'needsConfirmation') IS DISTINCT FROM 'array'
      OR jsonb_typeof(result_value->'nextRunSuggestions') IS DISTINCT FROM 'array'
      OR jsonb_typeof(result_value->'verifiedBugs') IS DISTINCT FROM 'array' THEN
      RAISE EXCEPTION 'INVALID_CALLBACK' USING ERRCODE='PT400'; END IF;
    IF jsonb_array_length(result_value->'targets') <> jsonb_array_length(s.snapshot->'targets')
      OR jsonb_array_length(result_value->'needsConfirmation')>100 OR jsonb_array_length(result_value->'nextRunSuggestions')>100
      OR jsonb_array_length(result_value->'verifiedBugs')>100
      OR jsonb_array_length(result_value->'verifiedBugs')>(result_value->>'verifiedBugCount')::integer
      OR (result_value->'summaryMessage' <> 'null'::jsonb AND NOT public.qa_text_valid(result_value->'summaryMessage',1,4000))
      OR (SELECT count(DISTINCT value->>'targetId') FROM jsonb_array_elements(result_value->'targets')) <> jsonb_array_length(result_value->'targets') THEN
      RAISE EXCEPTION 'INVALID_CALLBACK' USING ERRCODE='PT400'; END IF;
    FOR item IN SELECT value FROM jsonb_array_elements(result_value->'targets') LOOP
      IF NOT (item ?& ARRAY['targetId','status','reason']) OR item - ARRAY['targetId','status','reason'] <> '{}'::jsonb
        OR coalesce(item->>'status','') NOT IN ('checked','skipped','blocked')
        OR NOT EXISTS(SELECT 1 FROM jsonb_array_elements(s.snapshot->'targets') t WHERE t->>'id'=item->>'targetId')
        OR (item->'reason' <> 'null'::jsonb AND NOT public.qa_text_valid(item->'reason',1,2000)) THEN
        RAISE EXCEPTION 'INVALID_CALLBACK' USING ERRCODE='PT400'; END IF;
    END LOOP;
    FOR item IN SELECT value FROM jsonb_array_elements(result_value->'needsConfirmation') LOOP
      IF NOT (item ?& ARRAY['targetId','question','evidence']) OR item - ARRAY['targetId','question','evidence'] <> '{}'::jsonb
        OR NOT public.qa_text_valid(item->'question',1,2000) OR NOT public.qa_text_valid(item->'evidence',1,4000)
        OR NOT EXISTS(SELECT 1 FROM jsonb_array_elements(s.snapshot->'targets') t WHERE t->>'id'=item->>'targetId') THEN
        RAISE EXCEPTION 'INVALID_CALLBACK' USING ERRCODE='PT400'; END IF;
    END LOOP;
    FOR item IN SELECT value FROM jsonb_array_elements(result_value->'nextRunSuggestions') LOOP
      IF NOT (item ?& ARRAY['label','url','reason']) OR item - ARRAY['label','url','reason'] <> '{}'::jsonb
        OR NOT public.qa_text_valid(item->'label',1,200) OR NOT public.qa_text_valid(item->'reason',1,2000)
        OR NOT public.qa_bug_hunt_public_url(item->>'url') THEN
        RAISE EXCEPTION 'INVALID_CALLBACK' USING ERRCODE='PT400'; END IF;
    END LOOP;
    FOR item IN SELECT value FROM jsonb_array_elements(result_value->'verifiedBugs') LOOP
      IF NOT (item ?& ARRAY['bugId','targetId','title','steps','actual','expected','evidence'])
        OR item - ARRAY['bugId','targetId','title','steps','actual','expected','evidence'] <> '{}'::jsonb
        OR NOT public.qa_text_valid(item->'bugId',1,200) OR NOT public.qa_text_valid(item->'title',1,2000)
        OR NOT public.qa_text_valid(item->'steps',1,8000) OR NOT public.qa_text_valid(item->'actual',1,8000)
        OR NOT public.qa_text_valid(item->'expected',1,8000) OR NOT public.qa_text_valid(item->'evidence',1,8000)
        OR NOT EXISTS(SELECT 1 FROM jsonb_array_elements(s.snapshot->'targets') t WHERE t->>'id'=item->>'targetId') THEN
        RAISE EXCEPTION 'INVALID_CALLBACK' USING ERRCODE='PT400'; END IF;
    END LOOP;
  ELSIF p_event->>'status'='failed' THEN
    IF jsonb_typeof(p_event->'error') IS DISTINCT FROM 'object' OR NOT public.qa_text_valid(p_event->'error'->'code',1,100)
      OR NOT public.qa_text_valid(p_event->'error'->'message',1,2000)
      OR p_event->'error' - ARRAY['code','message'] <> '{}'::jsonb THEN
      RAISE EXCEPTION 'INVALID_CALLBACK' USING ERRCODE='PT400'; END IF;
  END IF;
  IF seq>r.last_sequence THEN
    applied := true;
    UPDATE public.qa_bug_hunt_runs SET last_sequence=seq,delivery_status='accepted',
      status=CASE p_event->>'status' WHEN 'result_submitted' THEN 'report_pending' ELSE p_event->>'status' END,
      result=result_value,last_error=p_event->'error',version=version+1,updated_at=clock_timestamp()
      WHERE run_id=r.run_id RETURNING * INTO r;
  END IF;
  INSERT INTO public.qa_bug_hunt_callback_receipts(event_id,run_id,owner_id,sequence,fingerprint,applied)
    VALUES((p_event->>'eventId')::uuid,r.run_id,r.owner_id,seq,fp,applied);
  RETURN jsonb_build_object('runId',r.run_id,'status',r.status,'replay',false,'applied',applied);
EXCEPTION WHEN invalid_text_representation THEN RAISE EXCEPTION 'INVALID_CALLBACK' USING ERRCODE='PT400';
END $$;

CREATE FUNCTION public.qa_bug_hunt_storage_cap_hash() RETURNS text
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = '' AS $$
  SELECT CASE WHEN cap ~ '^[0-9a-f]{64}$' THEN encode(sha256(convert_to(cap,'UTF8')),'hex') END
  FROM (SELECT nullif(current_setting('request.headers',true),'')::jsonb->>'x-qa-storage-capability' cap) h
$$;
CREATE FUNCTION public.qa_bug_hunt_storage_allowed(p_name text,p_write boolean) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = '' AS $$
  SELECT EXISTS(SELECT 1 FROM public.qa_bug_hunt_artifacts a
    JOIN public.qa_bug_hunt_runs r USING(run_id,owner_id)
    JOIN public.qa_members m ON m.user_id=a.owner_id AND m.active
    LEFT JOIN public.qa_bug_hunt_artifact_caps c USING(run_id,owner_id)
    WHERE a.object_name=p_name AND (
      (NOT p_write AND storage.allow_only_operation('object.get_authenticated') AND r.status='ready'
        AND a.ready_at IS NOT NULL AND a.owner_id=(SELECT auth.uid()))
      OR ((SELECT auth.uid()) IS NULL AND c.secret_hash=public.qa_bug_hunt_storage_cap_hash()
        AND ((p_write AND r.status='report_pending' AND a.ready_at IS NULL) OR
          (NOT p_write AND r.status IN ('report_pending','ready'))))))
$$;
CREATE POLICY qa_bug_hunt_storage_select ON storage.objects FOR SELECT TO anon,authenticated
  USING(bucket_id='qa-bug-hunt-reports' AND public.qa_bug_hunt_storage_allowed(name,false));
CREATE POLICY qa_bug_hunt_storage_select_fence ON storage.objects AS RESTRICTIVE FOR SELECT TO anon,authenticated
  USING(bucket_id<>'qa-bug-hunt-reports' OR (storage.allow_any_operation(ARRAY['object.get_authenticated','object.upload'])
    AND public.qa_bug_hunt_storage_allowed(name,false)));
CREATE POLICY qa_bug_hunt_storage_insert ON storage.objects FOR INSERT TO anon
  WITH CHECK(bucket_id='qa-bug-hunt-reports' AND public.qa_bug_hunt_storage_allowed(name,true));
CREATE POLICY qa_bug_hunt_storage_insert_fence ON storage.objects AS RESTRICTIVE FOR INSERT TO anon,authenticated
  WITH CHECK(bucket_id<>'qa-bug-hunt-reports' OR (storage.allow_only_operation('object.upload')
    AND public.qa_bug_hunt_storage_allowed(name,true)));
CREATE POLICY qa_bug_hunt_storage_update_fence ON storage.objects AS RESTRICTIVE FOR UPDATE TO anon,authenticated
  USING(bucket_id<>'qa-bug-hunt-reports') WITH CHECK(bucket_id<>'qa-bug-hunt-reports');
CREATE POLICY qa_bug_hunt_storage_delete_fence ON storage.objects AS RESTRICTIVE FOR DELETE TO anon,authenticated
  USING(bucket_id<>'qa-bug-hunt-reports');

CREATE FUNCTION public.qa_bug_hunt_upload_context(p_run_id uuid) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE r public.qa_bug_hunt_runs;
BEGIN
  SELECT runs.* INTO r FROM public.qa_bug_hunt_runs runs JOIN public.qa_bug_hunt_artifact_caps c USING(run_id,owner_id)
    JOIN public.qa_members m ON m.user_id=runs.owner_id AND m.active
    WHERE runs.run_id=p_run_id AND c.secret_hash=public.qa_bug_hunt_storage_cap_hash();
  IF NOT FOUND THEN RAISE EXCEPTION 'UNAUTHORIZED_CALLBACK' USING ERRCODE='PT401'; END IF;
  RETURN jsonb_build_object('snapshotId',r.snapshot_id,'status',r.status,'verifiedBugCount',r.result->'verifiedBugCount');
END $$;
CREATE FUNCTION public.qa_reserve_bug_hunt_artifact(p_run_id uuid,p_name text,p_size integer,p_sha text) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE r public.qa_bug_hunt_runs; a public.qa_bug_hunt_artifacts; replay boolean;
BEGIN
  PERFORM public.qa_bug_hunt_upload_context(p_run_id);
  SELECT * INTO r FROM public.qa_bug_hunt_runs WHERE run_id=p_run_id FOR UPDATE;
  IF p_name IS DISTINCT FROM 'Bug Report.xlsx' OR p_size IS NULL OR p_size NOT BETWEEN 1 AND 3145728
    OR p_sha IS NULL OR p_sha !~ '^[0-9a-f]{64}$' THEN RAISE EXCEPTION 'INVALID_REQUEST' USING ERRCODE='PT400'; END IF;
  IF r.status NOT IN ('report_pending','ready') OR r.result IS NULL THEN
    RAISE EXCEPTION 'ARTIFACT_NOT_READY' USING ERRCODE='PT409'; END IF;
  SELECT * INTO a FROM public.qa_bug_hunt_artifacts WHERE run_id=p_run_id;
  replay := FOUND;
  IF replay THEN
    IF (a.file_name,a.size_bytes,a.sha256) IS DISTINCT FROM (p_name,p_size,p_sha) THEN
      RAISE EXCEPTION 'ARTIFACT_CONFLICT' USING ERRCODE='PT409'; END IF;
  ELSE
    INSERT INTO public.qa_bug_hunt_artifacts(owner_id,run_id,file_name,size_bytes,sha256)
      VALUES(r.owner_id,p_run_id,p_name,p_size,p_sha) RETURNING * INTO a;
  END IF;
  RETURN jsonb_build_object('artifact',to_jsonb(a),'replay',replay);
END $$;
CREATE FUNCTION public.qa_finish_bug_hunt_artifact(p_run_id uuid,p_sha text) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE r public.qa_bug_hunt_runs; a public.qa_bug_hunt_artifacts; replay boolean;
BEGIN
  PERFORM public.qa_bug_hunt_upload_context(p_run_id);
  SELECT * INTO r FROM public.qa_bug_hunt_runs WHERE run_id=p_run_id FOR UPDATE;
  SELECT * INTO a FROM public.qa_bug_hunt_artifacts WHERE run_id=p_run_id;
  IF NOT FOUND OR a.sha256 IS DISTINCT FROM p_sha THEN RAISE EXCEPTION 'ARTIFACT_CONFLICT' USING ERRCODE='PT409'; END IF;
  IF r.status NOT IN ('report_pending','ready') THEN RAISE EXCEPTION 'ARTIFACT_NOT_READY' USING ERRCODE='PT409'; END IF;
  replay := a.ready_at IS NOT NULL;
  IF NOT replay THEN
    IF NOT EXISTS(SELECT 1 FROM storage.objects WHERE bucket_id='qa-bug-hunt-reports' AND name=a.object_name
      AND metadata->>'size'=a.size_bytes::text AND metadata->>'mimetype'='application/vnd.openxmlformats-officedocument.spreadsheetml.sheet') THEN
      RAISE EXCEPTION 'ARTIFACT_STORAGE_UNAVAILABLE' USING ERRCODE='PT503'; END IF;
    UPDATE public.qa_bug_hunt_artifacts SET ready_at=clock_timestamp() WHERE run_id=p_run_id RETURNING * INTO a;
    UPDATE public.qa_bug_hunt_runs SET status='ready',last_error=NULL,version=version+1,updated_at=clock_timestamp() WHERE run_id=p_run_id;
  END IF;
  RETURN jsonb_build_object('artifact',to_jsonb(a),'replay',replay);
END $$;

REVOKE ALL ON FUNCTION public.qa_bug_hunt_public_url(text),public.qa_bug_hunt_artifact_transition(),
  public.qa_bug_hunt_claim_dispatch(uuid,text,text,boolean,boolean),
  public.qa_bug_hunt_record_webhook_outcome(uuid,uuid,text,text,text),public.qa_apply_bug_hunt_callback(text,jsonb),
  public.qa_bug_hunt_storage_cap_hash(),public.qa_bug_hunt_storage_allowed(text,boolean),
  public.qa_bug_hunt_upload_context(uuid),public.qa_reserve_bug_hunt_artifact(uuid,text,integer,text),
  public.qa_finish_bug_hunt_artifact(uuid,text) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.qa_bug_hunt_claim_dispatch(uuid,text,text,boolean,boolean),
  public.qa_bug_hunt_record_webhook_outcome(uuid,uuid,text,text,text) TO authenticated;
GRANT EXECUTE ON FUNCTION public.qa_apply_bug_hunt_callback(text,jsonb),public.qa_bug_hunt_storage_allowed(text,boolean) TO anon,authenticated;
GRANT EXECUTE ON FUNCTION public.qa_bug_hunt_upload_context(uuid),public.qa_reserve_bug_hunt_artifact(uuid,text,integer,text),
  public.qa_finish_bug_hunt_artifact(uuid,text) TO anon;
COMMIT;
