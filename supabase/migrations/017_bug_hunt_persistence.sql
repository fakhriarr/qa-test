BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30s';

-- Provision explicitly per owner through an approved operator workflow. This migration grants no access.
CREATE TABLE public.qa_bug_hunt_registry (
  approval_id uuid PRIMARY KEY DEFAULT pg_catalog.gen_random_uuid(),
  owner_id uuid NOT NULL REFERENCES public.qa_members(user_id),
  environment_id text NOT NULL CHECK (environment_id ~ '^[A-Za-z0-9][A-Za-z0-9_-]{0,199}$' AND environment_id <> 'bug-hunt-fixture'),
  origin text NOT NULL CHECK (length(origin) <= 253 AND origin ~ '^https://([a-z0-9-]+[.])+[a-z0-9-]+$'),
  allowed_urls text[] NOT NULL CHECK (cardinality(allowed_urls) BETWEEN 1 AND 100 AND array_position(allowed_urls, NULL) IS NULL),
  active boolean NOT NULL DEFAULT false,
  revision integer NOT NULL DEFAULT 1 CHECK (revision > 0),
  UNIQUE (owner_id, environment_id)
);

CREATE TABLE public.qa_bug_hunt_drafts (
  draft_id uuid PRIMARY KEY DEFAULT pg_catalog.gen_random_uuid(),
  owner_id uuid NOT NULL REFERENCES public.qa_members(user_id),
  revision integer NOT NULL DEFAULT 1 CHECK (revision > 0),
  brief jsonb NOT NULL CHECK (jsonb_typeof(brief) = 'object'),
  targets jsonb NOT NULL CHECK (jsonb_typeof(targets) = 'array'),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (owner_id, draft_id)
);

CREATE TABLE public.qa_bug_hunt_snapshots (
  snapshot_id uuid PRIMARY KEY,
  owner_id uuid NOT NULL,
  draft_id uuid NOT NULL,
  draft_revision integer NOT NULL CHECK (draft_revision > 0),
  snapshot jsonb NOT NULL CHECK (jsonb_typeof(snapshot) = 'object'),
  sha256 text GENERATED ALWAYS AS (public.qa_fingerprint(snapshot)) STORED,
  FOREIGN KEY (owner_id, draft_id) REFERENCES public.qa_bug_hunt_drafts(owner_id, draft_id),
  UNIQUE (owner_id, snapshot_id)
);

CREATE TABLE public.qa_bug_hunt_runs (
  run_id uuid PRIMARY KEY DEFAULT pg_catalog.gen_random_uuid(),
  owner_id uuid NOT NULL,
  snapshot_id uuid NOT NULL,
  idempotency_key uuid NOT NULL,
  status text NOT NULL DEFAULT 'scope_locked' CHECK (status = 'scope_locked'),
  created_at timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (owner_id, snapshot_id) REFERENCES public.qa_bug_hunt_snapshots(owner_id, snapshot_id),
  UNIQUE (owner_id, snapshot_id),
  UNIQUE (owner_id, idempotency_key),
  UNIQUE (owner_id, run_id)
);

-- Metadata only. File storage, publication and machine-side writes require the integration contract.
CREATE TABLE public.qa_bug_hunt_artifacts (
  owner_id uuid NOT NULL,
  run_id uuid PRIMARY KEY,
  file_name text NOT NULL CHECK (file_name = 'Bug Report.xlsx'),
  size_bytes integer NOT NULL CHECK (size_bytes > 0),
  sha256 text NOT NULL CHECK (sha256 ~ '^[0-9a-f]{64}$'),
  created_at timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (owner_id, run_id) REFERENCES public.qa_bug_hunt_runs(owner_id, run_id)
);

ALTER TABLE public.qa_bug_hunt_registry ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.qa_bug_hunt_drafts ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.qa_bug_hunt_snapshots ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.qa_bug_hunt_runs ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.qa_bug_hunt_artifacts ENABLE ROW LEVEL SECURITY;

REVOKE ALL ON public.qa_bug_hunt_registry, public.qa_bug_hunt_drafts, public.qa_bug_hunt_snapshots,
  public.qa_bug_hunt_runs, public.qa_bug_hunt_artifacts FROM PUBLIC, anon, authenticated;
GRANT SELECT ON public.qa_bug_hunt_drafts, public.qa_bug_hunt_snapshots, public.qa_bug_hunt_runs,
  public.qa_bug_hunt_artifacts TO authenticated;

CREATE POLICY qa_bug_hunt_drafts_read ON public.qa_bug_hunt_drafts FOR SELECT TO authenticated
  USING (owner_id = (SELECT auth.uid()) AND EXISTS (SELECT 1 FROM public.qa_members m WHERE m.user_id = (SELECT auth.uid()) AND m.active));
CREATE POLICY qa_bug_hunt_snapshots_read ON public.qa_bug_hunt_snapshots FOR SELECT TO authenticated
  USING (owner_id = (SELECT auth.uid()) AND EXISTS (SELECT 1 FROM public.qa_members m WHERE m.user_id = (SELECT auth.uid()) AND m.active));
CREATE POLICY qa_bug_hunt_runs_read ON public.qa_bug_hunt_runs FOR SELECT TO authenticated
  USING (owner_id = (SELECT auth.uid()) AND EXISTS (SELECT 1 FROM public.qa_members m WHERE m.user_id = (SELECT auth.uid()) AND m.active));
CREATE POLICY qa_bug_hunt_artifacts_read ON public.qa_bug_hunt_artifacts FOR SELECT TO authenticated
  USING (owner_id = (SELECT auth.uid()) AND EXISTS (SELECT 1 FROM public.qa_members m WHERE m.user_id = (SELECT auth.uid()) AND m.active));

CREATE FUNCTION public.qa_bug_hunt_registry_version() RETURNS trigger
LANGUAGE plpgsql SET search_path = '' AS $$
DECLARE entry text;
BEGIN
  FOREACH entry IN ARRAY NEW.allowed_urls LOOP
    IF length(entry) > 2048 OR left(entry, length(NEW.origin)) <> NEW.origin OR
      substr(entry, length(NEW.origin) + 1) !~ '^/([A-Za-z0-9._~-]+/)*[A-Za-z0-9._~-]*$' OR
      substr(entry, length(NEW.origin) + 1) ~ '(^|/)[.]{1,2}(/|$)' THEN
      RAISE EXCEPTION 'INVALID_REGISTRY_URL' USING ERRCODE = '23514';
    END IF;
  END LOOP;
  IF TG_OP = 'UPDATE' THEN
    NEW.approval_id := OLD.approval_id;
    NEW.revision := OLD.revision + 1;
  ELSE
    NEW.revision := 1;
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER qa_bug_hunt_registry_version BEFORE INSERT OR UPDATE ON public.qa_bug_hunt_registry
  FOR EACH ROW EXECUTE FUNCTION public.qa_bug_hunt_registry_version();

CREATE FUNCTION public.qa_bug_hunt_immutable() RETURNS trigger
LANGUAGE plpgsql SET search_path = '' AS $$
BEGIN
  RAISE EXCEPTION 'BUG_HUNT_IMMUTABLE' USING ERRCODE = '23514';
END $$;
CREATE TRIGGER qa_bug_hunt_snapshot_immutable BEFORE UPDATE ON public.qa_bug_hunt_snapshots
  FOR EACH ROW EXECUTE FUNCTION public.qa_bug_hunt_immutable();
CREATE TRIGGER qa_bug_hunt_artifact_immutable BEFORE UPDATE ON public.qa_bug_hunt_artifacts
  FOR EACH ROW EXECUTE FUNCTION public.qa_bug_hunt_immutable();

CREATE FUNCTION public.qa_bug_hunt_validate_scope(p_owner uuid, p_brief jsonb, p_targets jsonb)
RETURNS public.qa_bug_hunt_registry LANGUAGE plpgsql SET search_path = '' AS $$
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
  SELECT * INTO approval FROM public.qa_bug_hunt_registry
    WHERE owner_id = p_owner AND environment_id = p_brief->>'environmentId' AND active FOR SHARE;
  IF NOT FOUND OR NOT (p_brief->>'startUrl' = ANY(approval.allowed_urls)) THEN
    RAISE EXCEPTION 'SCOPE_DENIED' USING ERRCODE = 'PT422';
  END IF;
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
    IF NOT (target_url = ANY(approval.allowed_urls)) OR target->>'url' ~ '[[:space:][:cntrl:]]' THEN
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

CREATE FUNCTION public.qa_bug_hunt_write_draft(p_id uuid, p_revision integer, p_brief jsonb, p_targets jsonb)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE u uuid := public.qa_actor(); d public.qa_bug_hunt_drafts;
BEGIN
  IF p_id IS NULL THEN
    IF p_revision IS NOT NULL THEN RAISE EXCEPTION 'INVALID_REQUEST' USING ERRCODE = 'PT400'; END IF;
    PERFORM public.qa_bug_hunt_validate_scope(u,p_brief,p_targets);
    INSERT INTO public.qa_bug_hunt_drafts(owner_id,brief,targets) VALUES (u,p_brief,p_targets) RETURNING * INTO d;
  ELSE
    SELECT * INTO d FROM public.qa_bug_hunt_drafts WHERE draft_id=p_id AND owner_id=u FOR UPDATE;
    IF NOT FOUND THEN RAISE EXCEPTION 'NOT_FOUND' USING ERRCODE = 'PT404'; END IF;
    IF d.revision IS DISTINCT FROM p_revision THEN RAISE EXCEPTION 'REVISION_CONFLICT' USING ERRCODE = 'PT409'; END IF;
    PERFORM public.qa_bug_hunt_validate_scope(u,p_brief,p_targets);
    UPDATE public.qa_bug_hunt_drafts SET revision=revision+1, brief=p_brief, targets=p_targets, updated_at=clock_timestamp()
      WHERE draft_id=p_id AND owner_id=u RETURNING * INTO d;
  END IF;
  RETURN jsonb_build_object('draftId',d.draft_id,'revision',d.revision,'brief',d.brief,'targets',d.targets);
END $$;

CREATE FUNCTION public.qa_bug_hunt_scan_scope(p_id uuid, p_revision integer)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE u uuid := public.qa_actor(); d public.qa_bug_hunt_drafts; approval public.qa_bug_hunt_registry;
BEGIN
  SELECT * INTO d FROM public.qa_bug_hunt_drafts WHERE draft_id=p_id AND owner_id=u FOR SHARE;
  IF NOT FOUND THEN RAISE EXCEPTION 'NOT_FOUND' USING ERRCODE = 'PT404'; END IF;
  IF d.revision IS DISTINCT FROM p_revision THEN RAISE EXCEPTION 'REVISION_CONFLICT' USING ERRCODE = 'PT409'; END IF;
  approval := public.qa_bug_hunt_validate_scope(u,d.brief,d.targets);
  RETURN jsonb_build_object('approvalId',approval.approval_id,'revision',approval.revision,'origin',approval.origin,
    'allowedUrls',approval.allowed_urls,'startUrl',d.brief->>'startUrl');
END $$;

CREATE FUNCTION public.qa_bug_hunt_start(p_id uuid, p_revision integer, p_key uuid)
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
        'brief',d.brief,'targets',chosen,'policyVersion','read-only-v1',
        'authorization',jsonb_build_object('approvalId',approval.approval_id,'revision',approval.revision,
          'origin',approval.origin,'allowedUrls',approval.allowed_urls)))
      RETURNING * INTO snap;
    INSERT INTO public.qa_bug_hunt_runs(owner_id,snapshot_id,idempotency_key)
      VALUES (u,snap.snapshot_id,p_key) RETURNING * INTO run;
  END IF;
  RETURN jsonb_build_object('runId',run.run_id,'status',run.status,'snapshotId',snap.snapshot_id,'snapshotHash',snap.sha256,'replay',replay);
END $$;

REVOKE ALL ON FUNCTION public.qa_bug_hunt_registry_version(), public.qa_bug_hunt_immutable(),
  public.qa_bug_hunt_validate_scope(uuid,jsonb,jsonb),
  public.qa_bug_hunt_write_draft(uuid,integer,jsonb,jsonb), public.qa_bug_hunt_scan_scope(uuid,integer),
  public.qa_bug_hunt_start(uuid,integer,uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.qa_bug_hunt_write_draft(uuid,integer,jsonb,jsonb),
  public.qa_bug_hunt_scan_scope(uuid,integer), public.qa_bug_hunt_start(uuid,integer,uuid) TO authenticated;
COMMIT;
