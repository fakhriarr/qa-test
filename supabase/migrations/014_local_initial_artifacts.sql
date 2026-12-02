-- Owner-authenticated initial Test Case uploads for the local generator.
-- Additive: existing webhook reservations, objects, jobs and artifact versions are preserved.
BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30s';

CREATE TABLE public.qa_local_artifact_uploads (
  owner_id uuid NOT NULL,
  job_id uuid NOT NULL,
  execution_id uuid NOT NULL,
  deliverable_id uuid NOT NULL UNIQUE REFERENCES public.qa_artifacts(deliverable_id),
  generation_key uuid NOT NULL,
  fingerprint text NOT NULL CHECK (fingerprint ~ '^[0-9a-f]{64}$'),
  file_name text NOT NULL CHECK (length(file_name) BETWEEN 1 AND 120),
  size_bytes integer NOT NULL CHECK (size_bytes BETWEEN 1 AND 3145728),
  sha256 text NOT NULL CHECK (sha256 ~ '^[0-9a-f]{64}$'),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (owner_id, generation_key),
  FOREIGN KEY (owner_id, job_id, execution_id) REFERENCES public.qa_jobs(owner_id, job_id, execution_id)
);

ALTER TABLE public.qa_local_artifact_uploads ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.qa_local_artifact_uploads FROM PUBLIC, anon, authenticated;

-- Detect a previous local initial generation before choosing the revision path.
-- A key is scoped to its owner and cannot be reused for another job, item or payload.
CREATE FUNCTION public.qa_local_artifact_key_exists(
  p_job uuid,
  p_item uuid,
  p_key uuid,
  p_fingerprint text
) RETURNS boolean LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = '' AS $$
DECLARE u uuid := public.qa_actor(); l public.qa_local_artifact_uploads;
BEGIN
  IF p_key IS NULL OR p_fingerprint IS NULL OR p_fingerprint !~ '^[0-9a-f]{64}$' THEN
    RAISE EXCEPTION 'INVALID_REQUEST' USING ERRCODE = 'PT400';
  END IF;
  SELECT * INTO l FROM public.qa_local_artifact_uploads
    WHERE owner_id = u AND generation_key = p_key;
  IF NOT FOUND THEN RETURN false; END IF;
  IF (l.job_id, l.deliverable_id, l.fingerprint) IS DISTINCT FROM (p_job, p_item, p_fingerprint) THEN
    RAISE EXCEPTION 'IDEMPOTENCY_CONFLICT' USING ERRCODE = 'PT409';
  END IF;
  RETURN true;
END; $$;

-- Reserve only a fresh, owner-owned Test Case artifact. Delivery/execution status is deliberately
-- irrelevant: this function performs no dispatch and never changes qa_jobs or webhook state.
CREATE FUNCTION public.qa_reserve_local_artifact(
  p_job uuid,
  p_item uuid,
  p_key uuid,
  p_fingerprint text,
  p_name text,
  p_size integer,
  p_sha text
) RETURNS public.qa_artifacts LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE u uuid := public.qa_actor(); a public.qa_artifacts; l public.qa_local_artifact_uploads;
BEGIN
  IF p_key IS NULL OR p_fingerprint IS NULL OR p_fingerprint !~ '^[0-9a-f]{64}$'
    OR p_name IS NULL OR p_name !~ '^[A-Za-z0-9][A-Za-z0-9_. -]{0,119}$'
    OR p_size IS NULL OR p_size NOT BETWEEN 1 AND 3145728
    OR p_sha IS NULL OR p_sha !~ '^[0-9a-f]{64}$' THEN
    RAISE EXCEPTION 'INVALID_REQUEST' USING ERRCODE = 'PT400';
  END IF;

  SELECT * INTO a FROM public.qa_artifacts
    WHERE owner_id = u AND job_id = p_job AND deliverable_id = p_item FOR UPDATE;
  IF NOT FOUND OR a.kind <> 'test_case' THEN
    RAISE EXCEPTION 'ARTIFACT_NOT_FOUND' USING ERRCODE = 'PT404';
  END IF;

  SELECT * INTO l FROM public.qa_local_artifact_uploads
    WHERE owner_id = u AND generation_key = p_key;
  IF FOUND THEN
    IF (l.job_id, l.deliverable_id, l.fingerprint) IS DISTINCT FROM (p_job, p_item, p_fingerprint) THEN
      RAISE EXCEPTION 'IDEMPOTENCY_CONFLICT' USING ERRCODE = 'PT409';
    END IF;
    -- A completed retry returns the current deliverable without another Storage write or version.
    IF a.ready_at IS NOT NULL THEN RETURN a; END IF;
    IF (a.sha256, a.file_name, a.size_bytes) IS DISTINCT FROM (l.sha256, l.file_name, l.size_bytes)
      OR (l.sha256, l.file_name, l.size_bytes) IS DISTINCT FROM (p_sha, p_name, p_size) THEN
      RAISE EXCEPTION 'ARTIFACT_CONFLICT' USING ERRCODE = 'PT409';
    END IF;
    RETURN a;
  END IF;

  -- Never replace a webhook reservation or any existing initial/revised file.
  IF a.sha256 IS NOT NULL OR a.ready_at IS NOT NULL THEN
    RAISE EXCEPTION 'ARTIFACT_CONFLICT' USING ERRCODE = 'PT409';
  END IF;

  UPDATE public.qa_artifacts SET sha256 = p_sha, file_name = p_name, size_bytes = p_size
    WHERE deliverable_id = a.deliverable_id RETURNING * INTO a;
  INSERT INTO public.qa_local_artifact_uploads (
    owner_id, job_id, execution_id, deliverable_id,
    generation_key, fingerprint, file_name, size_bytes, sha256
  ) VALUES (
    a.owner_id, a.job_id, a.execution_id, a.deliverable_id,
    p_key, p_fingerprint, p_name, p_size, p_sha
  );
  RETURN a;
END; $$;

-- Finalize only after the exact reserved owner object is visible in private Storage.
CREATE FUNCTION public.qa_finish_local_artifact(
  p_job uuid,
  p_item uuid,
  p_key uuid,
  p_fingerprint text,
  p_sha text
) RETURNS public.qa_artifacts LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE
  u uuid := public.qa_actor();
  a public.qa_artifacts;
  l public.qa_local_artifact_uploads;
  v public.qa_artifact_versions;
  ts timestamptz := clock_timestamp();
BEGIN
  IF p_key IS NULL OR p_fingerprint IS NULL OR p_fingerprint !~ '^[0-9a-f]{64}$'
    OR p_sha IS NULL OR p_sha !~ '^[0-9a-f]{64}$' THEN
    RAISE EXCEPTION 'INVALID_REQUEST' USING ERRCODE = 'PT400';
  END IF;

  SELECT * INTO a FROM public.qa_artifacts
    WHERE owner_id = u AND job_id = p_job AND deliverable_id = p_item FOR UPDATE;
  IF NOT FOUND OR a.kind <> 'test_case' THEN
    RAISE EXCEPTION 'ARTIFACT_NOT_FOUND' USING ERRCODE = 'PT404';
  END IF;
  SELECT * INTO l FROM public.qa_local_artifact_uploads
    WHERE owner_id = u AND generation_key = p_key;
  IF NOT FOUND OR (l.job_id, l.deliverable_id, l.fingerprint) IS DISTINCT FROM (p_job, p_item, p_fingerprint)
    OR l.sha256 IS DISTINCT FROM p_sha THEN
    RAISE EXCEPTION 'ARTIFACT_CONFLICT' USING ERRCODE = 'PT409';
  END IF;
  IF (a.sha256, a.file_name, a.size_bytes) IS DISTINCT FROM (l.sha256, l.file_name, l.size_bytes) THEN
    RAISE EXCEPTION 'ARTIFACT_CONFLICT' USING ERRCODE = 'PT409';
  END IF;
  IF a.ready_at IS NOT NULL THEN RETURN a; END IF;

  IF NOT EXISTS (SELECT 1 FROM storage.objects
    WHERE bucket_id = 'qa-deliverables' AND name = a.object_name AND (metadata->>'size') = a.size_bytes::text) THEN
    RAISE EXCEPTION 'ARTIFACT_STORAGE_UNAVAILABLE' USING ERRCODE = 'PT503';
  END IF;

  INSERT INTO public.qa_artifact_versions (
    deliverable_id, owner_id, job_id, execution_id,
    version_number, file_name, size_bytes, sha256,
    document_status, revision_note, object_name, ready_at, created_at
  ) VALUES (
    a.deliverable_id, a.owner_id, a.job_id, a.execution_id,
    1, a.file_name, a.size_bytes, a.sha256,
    'draft', 'Deliverable awal generator lokal', a.object_name, ts, ts
  ) ON CONFLICT (deliverable_id, version_number) DO NOTHING;

  SELECT * INTO v FROM public.qa_artifact_versions
    WHERE deliverable_id = a.deliverable_id AND version_number = 1;
  IF (v.sha256, v.file_name, v.size_bytes) IS DISTINCT FROM (a.sha256, a.file_name, a.size_bytes) THEN
    RAISE EXCEPTION 'ARTIFACT_CONFLICT' USING ERRCODE = 'PT409';
  END IF;

  UPDATE public.qa_artifacts SET
    ready_at = COALESCE(ready_at, v.ready_at),
    active_version_id = COALESCE(active_version_id, v.version_id),
    active_version_number = CASE WHEN active_version_number = 0 THEN 1 ELSE active_version_number END
  WHERE deliverable_id = a.deliverable_id RETURNING * INTO a;
  RETURN a;
END; $$;

-- Preserve webhook/capability access and add only owner-authenticated access to a locally reserved object.
CREATE OR REPLACE FUNCTION public.qa_storage_object_allowed(p_name text, p_write boolean) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = '' AS $$
  SELECT EXISTS (
    SELECT 1 FROM public.qa_artifacts a
    JOIN public.qa_members m ON m.user_id = a.owner_id AND m.active
    LEFT JOIN public.qa_artifact_upload_caps c ON c.deliverable_id = a.deliverable_id
    WHERE a.object_name = p_name AND (
      (NOT p_write
        AND storage.allow_any_operation(ARRAY[
          'object.get_authenticated',
          'object.get_authenticated_info',
          'object.head_authenticated_info',
          'object.info_authenticated'
        ])
        AND a.owner_id = (SELECT auth.uid())
        AND (a.ready_at IS NOT NULL OR EXISTS (
          SELECT 1 FROM public.qa_local_artifact_uploads l
          WHERE l.deliverable_id = a.deliverable_id AND l.owner_id = (SELECT auth.uid())
        )))
      OR ((SELECT auth.uid()) IS NULL AND a.sha256 IS NOT NULL
        AND (NOT p_write OR a.ready_at IS NULL)
        AND c.secret_hash = (SELECT public.qa_storage_cap_hash()))
      OR (p_write AND a.ready_at IS NULL AND a.owner_id = (SELECT auth.uid())
        AND EXISTS (
          SELECT 1 FROM public.qa_local_artifact_uploads l
          WHERE l.deliverable_id = a.deliverable_id AND l.owner_id = (SELECT auth.uid())
        ))
    )
  )
  OR EXISTS (
    SELECT 1 FROM public.qa_artifact_versions v
    JOIN public.qa_members m ON m.user_id = v.owner_id AND m.active
    WHERE v.object_name = p_name AND (
      (NOT p_write
        AND storage.allow_any_operation(ARRAY[
          'object.get_authenticated',
          'object.get_authenticated_info',
          'object.head_authenticated_info',
          'object.info_authenticated'
        ])
        AND v.ready_at IS NOT NULL
        AND v.owner_id = (SELECT auth.uid()))
      OR ((SELECT auth.uid()) IS NULL
        AND (NOT p_write OR v.ready_at IS NULL)
        AND EXISTS (
          SELECT 1 FROM public.qa_artifact_revision_grants g
          WHERE g.deliverable_id = v.deliverable_id
            AND g.revoked_at IS NULL
            AND g.expires_at > clock_timestamp()
            AND g.storage_cap_hash = (SELECT public.qa_storage_cap_hash())
        ))
      OR ((SELECT auth.uid()) IS NULL
        AND NOT p_write
        AND v.ready_at IS NOT NULL
        AND EXISTS (
          SELECT 1 FROM public.qa_artifact_upload_caps c
          WHERE c.deliverable_id = v.deliverable_id
            AND c.secret_hash = (SELECT public.qa_storage_cap_hash())
        ))
    )
  )
$$;

-- The existing restrictive fence remains in force; this permissive policy adds owner INSERT only.
CREATE POLICY qa_storage_local_insert ON storage.objects FOR INSERT TO authenticated
  WITH CHECK (bucket_id = 'qa-deliverables' AND public.qa_storage_object_allowed(name, true));

REVOKE ALL ON FUNCTION public.qa_local_artifact_key_exists(uuid, uuid, uuid, text),
  public.qa_reserve_local_artifact(uuid, uuid, uuid, text, text, integer, text),
  public.qa_finish_local_artifact(uuid, uuid, uuid, text, text),
  public.qa_storage_object_allowed(text, boolean)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.qa_local_artifact_key_exists(uuid, uuid, uuid, text),
  public.qa_reserve_local_artifact(uuid, uuid, uuid, text, text, integer, text),
  public.qa_finish_local_artifact(uuid, uuid, uuid, text, text) TO authenticated;
GRANT EXECUTE ON FUNCTION public.qa_storage_object_allowed(text, boolean) TO anon, authenticated;

COMMIT;
