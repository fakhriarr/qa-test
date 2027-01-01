BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30s';

INSERT INTO storage.buckets(id, name, public, file_size_limit, allowed_mime_types)
VALUES ('qa-bug-hunt-proofs', 'qa-bug-hunt-proofs', false, 2097152, ARRAY['image/png','image/jpeg','image/webp']);

CREATE TABLE public.qa_bug_hunt_proof_public_ids (
  public_id text PRIMARY KEY CHECK (public_id ~ '^[A-Za-z0-9_-]{42}[AEIMQUYcgkosw048]$')
);
CREATE TABLE public.qa_bug_hunt_proofs (
  proof_id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  owner_id uuid NOT NULL,
  run_id uuid NOT NULL,
  bug_id text COLLATE "C" NOT NULL CHECK (bug_id ~ '^[A-Za-z0-9-]{1,64}$'),
  public_id text NOT NULL UNIQUE REFERENCES public.qa_bug_hunt_proof_public_ids(public_id),
  object_name text GENERATED ALWAYS AS ('proofs/' || proof_id::text) STORED UNIQUE,
  mime_type text NOT NULL CHECK (mime_type IN ('image/png','image/jpeg','image/webp')),
  size_bytes integer NOT NULL CHECK (size_bytes BETWEEN 1 AND 2097152),
  sha256 text NOT NULL CHECK (sha256 ~ '^[0-9a-f]{64}$'),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  ready_at timestamptz,
  read_cap_hash text NOT NULL CHECK (read_cap_hash ~ '^[0-9a-f]{64}$'),
  delete_cap_hash text NOT NULL CHECK (delete_cap_hash ~ '^[0-9a-f]{64}$'),
  delete_started_at timestamptz,
  delete_had_object boolean,
  upload_claimed boolean NOT NULL DEFAULT false,
  FOREIGN KEY (owner_id,run_id) REFERENCES public.qa_bug_hunt_runs(owner_id,run_id),
  UNIQUE (run_id,bug_id),
  CHECK ((delete_started_at IS NULL) = (delete_had_object IS NULL))
);
ALTER TABLE public.qa_bug_hunt_proofs ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.qa_bug_hunt_proof_public_ids ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.qa_bug_hunt_proof_public_ids,public.qa_bug_hunt_proofs FROM PUBLIC,anon,authenticated;
GRANT SELECT (owner_id,run_id,public_id,bug_id,mime_type,size_bytes,created_at,ready_at,delete_started_at)
  ON public.qa_bug_hunt_proofs TO authenticated;
CREATE POLICY qa_bug_hunt_proofs_owner ON public.qa_bug_hunt_proofs FOR SELECT TO authenticated
  USING (owner_id=(SELECT auth.uid()) AND EXISTS (
    SELECT 1 FROM public.qa_members m WHERE m.user_id=owner_id AND m.active
  ));

CREATE SCHEMA IF NOT EXISTS qa_bug_hunt_proof_private;
REVOKE ALL ON SCHEMA qa_bug_hunt_proof_private FROM PUBLIC,anon,authenticated;
GRANT USAGE ON SCHEMA qa_bug_hunt_proof_private TO anon,authenticated;

CREATE FUNCTION qa_bug_hunt_proof_private.header(p_name text) RETURNS text
LANGUAGE sql STABLE SET search_path = '' AS $$
  SELECT nullif(current_setting('request.headers',true),'')::jsonb->>p_name
$$;
CREATE FUNCTION qa_bug_hunt_proof_private.cap_hash(p_name text) RETURNS text
LANGUAGE sql STABLE SET search_path = '' AS $$
  SELECT CASE WHEN cap ~ '^[0-9a-f]{64}$' THEN encode(sha256(convert_to(cap,'UTF8')),'hex') END
  FROM (SELECT qa_bug_hunt_proof_private.header(p_name) AS cap) h
$$;
CREATE FUNCTION qa_bug_hunt_proof_private.guard_enabled() RETURNS boolean
LANGUAGE sql STABLE SET search_path = '' AS $$
  SELECT EXISTS (SELECT 1 FROM pg_catalog.pg_trigger
    WHERE tgrelid='storage.objects'::regclass AND tgname='qa_bug_hunt_proof_finalize_guard' AND tgenabled IN ('O','A'))
$$;
CREATE FUNCTION qa_bug_hunt_proof_private.read_allowed(p_name text) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = '' AS $$
  SELECT EXISTS (SELECT 1 FROM public.qa_bug_hunt_proofs p
    WHERE p.object_name=p_name AND p.ready_at IS NOT NULL AND p.delete_started_at IS NULL
      AND p.public_id=qa_bug_hunt_proof_private.header('x-qa-proof-id')
      AND p.read_cap_hash=qa_bug_hunt_proof_private.cap_hash('x-qa-proof-read-capability'))
$$;
CREATE FUNCTION qa_bug_hunt_proof_private.machine_allowed(p_name text,p_write boolean) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = '' AS $$
  SELECT EXISTS (SELECT 1 FROM public.qa_bug_hunt_proofs p
    JOIN public.qa_bug_hunt_runs r USING(run_id,owner_id)
    JOIN public.qa_bug_hunt_artifact_caps c USING(run_id,owner_id)
    JOIN public.qa_members m ON m.user_id=p.owner_id AND m.active
    WHERE p.object_name=p_name AND p.delete_started_at IS NULL
      AND p.public_id=qa_bug_hunt_proof_private.header('x-qa-proof-id')
      AND c.secret_hash=public.qa_bug_hunt_storage_cap_hash()
      AND r.status IN ('report_pending','ready') AND r.result IS NOT NULL
      AND (NOT p_write OR (p.ready_at IS NULL AND (p.upload_claimed OR qa_bug_hunt_proof_private.guard_enabled()))))
$$;
CREATE FUNCTION qa_bug_hunt_proof_private.anon_select(p_name text) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = '' AS $$
  SELECT (storage.allow_any_operation(ARRAY[
      'object.get_authenticated','object.get_authenticated_info','object.head_authenticated_info','object.info_authenticated'
    ]) AND (qa_bug_hunt_proof_private.read_allowed(p_name) OR qa_bug_hunt_proof_private.machine_allowed(p_name,false)))
    OR (storage.allow_only_operation('object.upload') AND qa_bug_hunt_proof_private.machine_allowed(p_name,true))
$$;
CREATE FUNCTION qa_bug_hunt_proof_private.anon_insert(p_name text) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = '' AS $$
  SELECT storage.allow_only_operation('object.upload') AND qa_bug_hunt_proof_private.machine_allowed(p_name,true)
$$;
CREATE FUNCTION qa_bug_hunt_proof_private.owner_delete(p_name text) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = '' AS $$
  SELECT storage.allow_only_operation('object.delete_many') AND EXISTS (
    SELECT 1 FROM public.qa_bug_hunt_proofs p
    JOIN public.qa_members m ON m.user_id=p.owner_id AND m.active
    WHERE p.object_name=p_name AND p.owner_id=(SELECT auth.uid()) AND p.delete_started_at IS NOT NULL
      AND p.run_id::text=qa_bug_hunt_proof_private.header('x-qa-proof-delete-run')
      AND p.delete_cap_hash=qa_bug_hunt_proof_private.cap_hash('x-qa-proof-delete-capability'))
$$;

CREATE POLICY qa_bh_proof_anon_select ON storage.objects FOR SELECT TO anon
  USING (bucket_id='qa-bug-hunt-proofs' AND qa_bug_hunt_proof_private.anon_select(name));
CREATE POLICY qa_bh_proof_anon_select_fence ON storage.objects AS RESTRICTIVE FOR SELECT TO anon
  USING (bucket_id<>'qa-bug-hunt-proofs' OR qa_bug_hunt_proof_private.anon_select(name));
CREATE POLICY qa_bh_proof_anon_insert ON storage.objects FOR INSERT TO anon
  WITH CHECK (bucket_id='qa-bug-hunt-proofs' AND qa_bug_hunt_proof_private.anon_insert(name));
CREATE POLICY qa_bh_proof_anon_insert_fence ON storage.objects AS RESTRICTIVE FOR INSERT TO anon
  WITH CHECK (bucket_id<>'qa-bug-hunt-proofs' OR qa_bug_hunt_proof_private.anon_insert(name));
CREATE POLICY qa_bh_proof_owner_insert_fence ON storage.objects AS RESTRICTIVE FOR INSERT TO authenticated
  WITH CHECK (bucket_id<>'qa-bug-hunt-proofs');
CREATE POLICY qa_bh_proof_owner_select ON storage.objects FOR SELECT TO authenticated
  USING (bucket_id='qa-bug-hunt-proofs' AND qa_bug_hunt_proof_private.owner_delete(name));
CREATE POLICY qa_bh_proof_owner_select_fence ON storage.objects AS RESTRICTIVE FOR SELECT TO authenticated
  USING (bucket_id<>'qa-bug-hunt-proofs' OR qa_bug_hunt_proof_private.owner_delete(name));
CREATE POLICY qa_bh_proof_owner_delete ON storage.objects FOR DELETE TO authenticated
  USING (bucket_id='qa-bug-hunt-proofs' AND qa_bug_hunt_proof_private.owner_delete(name));
CREATE POLICY qa_bh_proof_owner_delete_fence ON storage.objects AS RESTRICTIVE FOR DELETE TO authenticated
  USING (bucket_id<>'qa-bug-hunt-proofs' OR qa_bug_hunt_proof_private.owner_delete(name));
CREATE POLICY qa_bh_proof_anon_delete_fence ON storage.objects AS RESTRICTIVE FOR DELETE TO anon
  USING (bucket_id<>'qa-bug-hunt-proofs');
CREATE POLICY qa_bh_proof_update_fence ON storage.objects AS RESTRICTIVE FOR UPDATE TO anon,authenticated
  USING (bucket_id<>'qa-bug-hunt-proofs') WITH CHECK (bucket_id<>'qa-bug-hunt-proofs');
CREATE POLICY qa_bh_proof_bucket_fence ON storage.buckets AS RESTRICTIVE FOR ALL TO anon,authenticated
  USING (id<>'qa-bug-hunt-proofs') WITH CHECK (id<>'qa-bug-hunt-proofs');

CREATE FUNCTION qa_bug_hunt_proof_private.guard_storage_write() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
BEGIN
  IF TG_OP='UPDATE' AND OLD.bucket_id='qa-bug-hunt-proofs' THEN
    IF (OLD.bucket_id,OLD.name) IS DISTINCT FROM (NEW.bucket_id,NEW.name) THEN
      RAISE EXCEPTION 'Cannot move a Bug Hunt proof' USING ERRCODE='23514';
    END IF;
    IF OLD.version IS NOT DISTINCT FROM NEW.version THEN RETURN NEW; END IF;
  END IF;
  IF NEW.bucket_id='qa-bug-hunt-proofs' THEN
    PERFORM 1 FROM public.qa_bug_hunt_proofs p
      WHERE p.object_name=NEW.name AND p.ready_at IS NULL AND p.delete_started_at IS NULL FOR SHARE;
    IF NOT FOUND THEN RAISE EXCEPTION 'Proof upload reservation is closed' USING ERRCODE='23514'; END IF;
  END IF;
  RETURN NEW;
END $$;

-- Managed installations can grant CREATE POLICY independently of TRIGGER.
-- When no trigger can be installed, the writer claim and delete intent below
-- retain the generation while there might still be a Storage write in flight.
DO $$
BEGIN
  IF has_table_privilege('storage.objects','TRIGGER') THEN
    CREATE TRIGGER qa_bug_hunt_proof_finalize_guard
      BEFORE INSERT OR UPDATE OF bucket_id,name,version ON storage.objects
      FOR EACH ROW EXECUTE FUNCTION qa_bug_hunt_proof_private.guard_storage_write();
  END IF;
EXCEPTION WHEN insufficient_privilege THEN
  RAISE NOTICE 'Bug Hunt proof finalization uses the single-writer RPC guard';
END $$;

CREATE FUNCTION qa_bug_hunt_proof_private.lock_upload_run(p_run_id uuid) RETURNS uuid
LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE r public.qa_bug_hunt_runs;
BEGIN
  SELECT runs.* INTO r FROM public.qa_bug_hunt_runs runs
    JOIN public.qa_bug_hunt_artifact_caps c USING(run_id,owner_id)
    JOIN public.qa_members m ON m.user_id=runs.owner_id AND m.active
    WHERE runs.run_id=p_run_id AND c.secret_hash=public.qa_bug_hunt_storage_cap_hash()
    FOR UPDATE OF runs;
  IF NOT FOUND THEN RAISE EXCEPTION 'UNAUTHORIZED_CALLBACK' USING ERRCODE='PT401'; END IF;
  IF r.status NOT IN ('report_pending','ready') OR r.result IS NULL THEN
    RAISE EXCEPTION 'PROOF_NOT_READY' USING ERRCODE='PT409';
  END IF;
  RETURN r.owner_id;
END $$;

CREATE FUNCTION public.qa_bug_hunt_reserve_proof(p_run_id uuid,p_bug_id text,p_candidate_public_id text,
  p_mime text,p_size integer,p_sha text,p_read_cap_hash text,p_delete_cap_hash text) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE owner uuid; p public.qa_bug_hunt_proofs;
BEGIN
  owner := qa_bug_hunt_proof_private.lock_upload_run(p_run_id);
  IF p_bug_id IS NULL OR p_bug_id !~ '^[A-Za-z0-9-]{1,64}$' THEN
    RAISE EXCEPTION 'INVALID_PROOF_ID' USING ERRCODE='PT422';
  END IF;
  IF p_candidate_public_id IS NULL OR p_candidate_public_id !~ '^[A-Za-z0-9_-]{42}[AEIMQUYcgkosw048]$'
    OR p_mime IS NULL OR p_mime NOT IN ('image/png','image/jpeg','image/webp')
    OR p_size IS NULL OR p_size NOT BETWEEN 1 AND 2097152 OR p_sha IS NULL OR p_sha !~ '^[0-9a-f]{64}$'
    OR p_read_cap_hash IS NULL OR p_read_cap_hash !~ '^[0-9a-f]{64}$'
    OR p_delete_cap_hash IS NULL OR p_delete_cap_hash !~ '^[0-9a-f]{64}$' THEN
    RAISE EXCEPTION 'INVALID_PROOF' USING ERRCODE='PT422';
  END IF;
  SELECT * INTO p FROM public.qa_bug_hunt_proofs WHERE run_id=p_run_id AND bug_id=p_bug_id FOR UPDATE;
  IF FOUND THEN
    IF p.delete_started_at IS NOT NULL THEN RAISE EXCEPTION 'PROOF_DELETING' USING ERRCODE='PT409'; END IF;
    IF (p.mime_type,p.size_bytes,p.sha256) IS DISTINCT FROM (p_mime,p_size,p_sha) THEN
      RAISE EXCEPTION 'PROOF_CONFLICT' USING ERRCODE='PT409';
    END IF;
  ELSE
    IF (SELECT count(*) FROM public.qa_bug_hunt_proofs WHERE run_id=p_run_id)>=500 THEN
      RAISE EXCEPTION 'PROOF_LIMIT_REACHED' USING ERRCODE='PT409';
    END IF;
    INSERT INTO public.qa_bug_hunt_proof_public_ids(public_id) VALUES (p_candidate_public_id) ON CONFLICT DO NOTHING;
    IF NOT FOUND THEN RAISE EXCEPTION 'PROOF_ID_COLLISION' USING ERRCODE='PT409'; END IF;
    INSERT INTO public.qa_bug_hunt_proofs(owner_id,run_id,bug_id,public_id,mime_type,size_bytes,sha256,read_cap_hash,delete_cap_hash)
      VALUES (owner,p_run_id,p_bug_id,p_candidate_public_id,p_mime,p_size,p_sha,p_read_cap_hash,p_delete_cap_hash)
      RETURNING * INTO p;
  END IF;
  RETURN jsonb_build_object('publicId',p.public_id,'objectName',p.object_name,'ready',p.ready_at IS NOT NULL);
END $$;

CREATE FUNCTION qa_bug_hunt_proof_private.lock_upload(p_run_id uuid,p_bug_id text,p_public_id text,p_sha text)
RETURNS public.qa_bug_hunt_proofs
LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE p public.qa_bug_hunt_proofs;
BEGIN
  PERFORM qa_bug_hunt_proof_private.lock_upload_run(p_run_id);
  SELECT * INTO p FROM public.qa_bug_hunt_proofs
    WHERE run_id=p_run_id AND bug_id=p_bug_id AND public_id=p_public_id AND sha256=p_sha FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'PROOF_CONFLICT' USING ERRCODE='PT409'; END IF;
  IF p.delete_started_at IS NOT NULL THEN RAISE EXCEPTION 'PROOF_DELETING' USING ERRCODE='PT409'; END IF;
  RETURN p;
END $$;

CREATE FUNCTION public.qa_bug_hunt_claim_proof_upload(p_run_id uuid,p_bug_id text,p_public_id text,p_sha text)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE p public.qa_bug_hunt_proofs;
BEGIN
  p := qa_bug_hunt_proof_private.lock_upload(p_run_id,p_bug_id,p_public_id,p_sha);
  IF p.ready_at IS NOT NULL THEN RETURN false; END IF;
  IF qa_bug_hunt_proof_private.guard_enabled() THEN RETURN true; END IF;
  IF p.upload_claimed THEN RETURN false; END IF;
  UPDATE public.qa_bug_hunt_proofs SET upload_claimed=true WHERE proof_id=p.proof_id;
  RETURN true;
END $$;

CREATE FUNCTION public.qa_bug_hunt_finish_proof(p_run_id uuid,p_bug_id text,p_public_id text,p_sha text)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE p public.qa_bug_hunt_proofs;
BEGIN
  p := qa_bug_hunt_proof_private.lock_upload(p_run_id,p_bug_id,p_public_id,p_sha);
  IF p.ready_at IS NOT NULL THEN RETURN jsonb_build_object('replay',true); END IF;
  IF NOT EXISTS (SELECT 1 FROM storage.objects o WHERE o.bucket_id='qa-bug-hunt-proofs' AND o.name=p.object_name
    AND o.metadata->>'size'=p.size_bytes::text AND o.metadata->>'mimetype'=p.mime_type) THEN
    RAISE EXCEPTION 'PROOF_STORAGE_UNAVAILABLE' USING ERRCODE='PT503';
  END IF;
  UPDATE public.qa_bug_hunt_proofs SET ready_at=clock_timestamp() WHERE proof_id=p.proof_id;
  RETURN jsonb_build_object('replay',false);
END $$;

CREATE FUNCTION public.qa_bug_hunt_resolve_proof(p_public_id text) RETURNS jsonb
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = '' AS $$
  SELECT jsonb_build_object('objectName',p.object_name,'mimeType',p.mime_type,'sizeBytes',p.size_bytes,'sha256',p.sha256)
  FROM public.qa_bug_hunt_proofs p WHERE p.public_id=p_public_id AND qa_bug_hunt_proof_private.read_allowed(p.object_name)
$$;

CREATE FUNCTION qa_bug_hunt_proof_private.owner_run(p_run_id uuid) RETURNS uuid
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = '' AS $$
DECLARE owner uuid;
BEGIN
  SELECT r.owner_id INTO owner FROM public.qa_bug_hunt_runs r
    JOIN public.qa_members m ON m.user_id=r.owner_id AND m.active
    WHERE r.run_id=p_run_id AND r.owner_id=(SELECT auth.uid());
  IF NOT FOUND THEN RAISE EXCEPTION 'NOT_FOUND' USING ERRCODE='PT404'; END IF;
  RETURN owner;
END $$;

CREATE FUNCTION public.qa_bug_hunt_list_proofs(p_run_id uuid) RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = '' AS $$
DECLARE owner uuid;
BEGIN
  owner := qa_bug_hunt_proof_private.owner_run(p_run_id);
  RETURN (SELECT coalesce(jsonb_agg(jsonb_build_object(
    'publicId',p.public_id,'bugId',p.bug_id,'mimeType',p.mime_type,'sizeBytes',p.size_bytes,
    'createdAt',p.created_at,'readyAt',p.ready_at,'state',CASE WHEN p.delete_started_at IS NOT NULL THEN 'deleting'
      WHEN p.ready_at IS NOT NULL THEN 'ready' ELSE 'pending' END) ORDER BY p.bug_id), '[]'::jsonb)
    FROM (SELECT * FROM public.qa_bug_hunt_proofs WHERE owner_id=owner AND run_id=p_run_id ORDER BY bug_id LIMIT 500) p);
END $$;

CREATE FUNCTION public.qa_bug_hunt_begin_proof_delete(p_run_id uuid,p_public_id text)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE p public.qa_bug_hunt_proofs; targets jsonb := '[]'::jsonb; owner uuid; cap text;
BEGIN
  owner := qa_bug_hunt_proof_private.owner_run(p_run_id);
  PERFORM 1 FROM public.qa_bug_hunt_runs WHERE run_id=p_run_id AND owner_id=owner FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'NOT_FOUND' USING ERRCODE='PT404'; END IF;
  cap := qa_bug_hunt_proof_private.cap_hash('x-qa-proof-delete-capability');
  FOR p IN SELECT * FROM public.qa_bug_hunt_proofs WHERE run_id=p_run_id AND owner_id=owner
    AND (p_public_id IS NULL OR public_id=p_public_id) ORDER BY bug_id LIMIT 500 FOR UPDATE
  LOOP
    IF cap IS DISTINCT FROM p.delete_cap_hash OR
      qa_bug_hunt_proof_private.header('x-qa-proof-delete-run') IS DISTINCT FROM p_run_id::text THEN
      RAISE EXCEPTION 'PROOF_STORAGE_UNAVAILABLE' USING ERRCODE='PT503';
    END IF;
    IF p.delete_started_at IS NULL THEN
      UPDATE public.qa_bug_hunt_proofs SET delete_started_at=clock_timestamp(),
        delete_had_object=p.ready_at IS NOT NULL OR p.upload_claimed OR EXISTS (
          SELECT 1 FROM storage.objects o WHERE o.bucket_id='qa-bug-hunt-proofs' AND o.name=p.object_name
        )
      WHERE proof_id=p.proof_id RETURNING * INTO p;
    END IF;
    targets := targets || jsonb_build_object('publicId',p.public_id,'bugId',p.bug_id,
      'objectName',p.object_name,'hadObject',p.delete_had_object);
  END LOOP;
  RETURN targets;
END $$;

CREATE FUNCTION public.qa_bug_hunt_finish_proof_delete(p_run_id uuid,p_public_ids text[])
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE p public.qa_bug_hunt_proofs; removed jsonb := '[]'::jsonb; owner uuid; cap text;
BEGIN
  owner := qa_bug_hunt_proof_private.owner_run(p_run_id);
  PERFORM 1 FROM public.qa_bug_hunt_runs WHERE run_id=p_run_id AND owner_id=owner FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'NOT_FOUND' USING ERRCODE='PT404'; END IF;
  IF p_public_ids IS NULL OR cardinality(p_public_ids)>500 THEN RAISE EXCEPTION 'INVALID_PROOF_ID' USING ERRCODE='PT422'; END IF;
  cap := qa_bug_hunt_proof_private.cap_hash('x-qa-proof-delete-capability');
  IF cap IS NULL OR qa_bug_hunt_proof_private.header('x-qa-proof-delete-run') IS DISTINCT FROM p_run_id::text THEN
    RAISE EXCEPTION 'PROOF_STORAGE_UNAVAILABLE' USING ERRCODE='PT503';
  END IF;
  FOR p IN SELECT * FROM public.qa_bug_hunt_proofs WHERE run_id=p_run_id AND owner_id=owner
    AND public_id=ANY(p_public_ids) AND delete_started_at IS NOT NULL AND delete_cap_hash=cap
    ORDER BY bug_id FOR UPDATE
  LOOP
    IF NOT EXISTS (SELECT 1 FROM storage.objects o WHERE o.bucket_id='qa-bug-hunt-proofs' AND o.name=p.object_name) THEN
      DELETE FROM public.qa_bug_hunt_proofs WHERE proof_id=p.proof_id;
      removed := removed || to_jsonb(p.public_id);
    END IF;
  END LOOP;
  RETURN removed;
END $$;

REVOKE ALL ON ALL FUNCTIONS IN SCHEMA qa_bug_hunt_proof_private FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION qa_bug_hunt_proof_private.anon_select(text),qa_bug_hunt_proof_private.anon_insert(text) TO anon;
GRANT EXECUTE ON FUNCTION qa_bug_hunt_proof_private.owner_delete(text) TO authenticated;
REVOKE ALL ON FUNCTION public.qa_bug_hunt_reserve_proof(uuid,text,text,text,integer,text,text,text),
  public.qa_bug_hunt_claim_proof_upload(uuid,text,text,text),public.qa_bug_hunt_finish_proof(uuid,text,text,text),
  public.qa_bug_hunt_resolve_proof(text),public.qa_bug_hunt_list_proofs(uuid),
  public.qa_bug_hunt_begin_proof_delete(uuid,text),public.qa_bug_hunt_finish_proof_delete(uuid,text[])
  FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.qa_bug_hunt_reserve_proof(uuid,text,text,text,integer,text,text,text),
  public.qa_bug_hunt_claim_proof_upload(uuid,text,text,text),public.qa_bug_hunt_finish_proof(uuid,text,text,text),
  public.qa_bug_hunt_resolve_proof(text) TO anon;
GRANT EXECUTE ON FUNCTION public.qa_bug_hunt_list_proofs(uuid),public.qa_bug_hunt_begin_proof_delete(uuid,text),
  public.qa_bug_hunt_finish_proof_delete(uuid,text[]) TO authenticated;

COMMIT;
