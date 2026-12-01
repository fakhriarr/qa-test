-- Additive migration over 011_qa_testing_environments_staging.sql.
-- Moves the target registry from deployment env vars to owner-scoped rows in
-- public.qa_test_environments: entry path, expected title/text marker, and an optional
-- fixed route map. Existing environments are backfilled with safe defaults ('/' and no
-- marker) and stale "unregistered_target" statuses are reset to "unchecked".
-- Idempotent and transactional. No data is deleted; no column is dropped.
BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30s';

-- 1. Safe-path / route helpers shared by constraints and RPCs.
CREATE OR REPLACE FUNCTION public.qa_is_safe_staging_path(p_path text)
RETURNS boolean LANGUAGE sql IMMUTABLE SET search_path = '' AS $$
  SELECT COALESCE(
    p_path IS NOT NULL
    AND pg_catalog.length(p_path) BETWEEN 1 AND 200
    AND pg_catalog.left(p_path, 1) = '/'
    AND pg_catalog.left(p_path, 2) <> '//'
    AND p_path !~ '[?#]'
    AND p_path !~ '[[:space:][:cntrl:]]'
    AND pg_catalog.strpos(p_path, pg_catalog.chr(92)) = 0
    AND p_path !~ '(^|/)\.\.?(/|$)',
    false
  );
$$;

CREATE OR REPLACE FUNCTION public.qa_staging_routes_valid(p_routes jsonb)
RETURNS boolean LANGUAGE sql IMMUTABLE SET search_path = '' AS $$
  SELECT COALESCE(
    pg_catalog.jsonb_typeof(p_routes) = 'object'
    AND pg_catalog.length(p_routes::text) <= 4096
    AND NOT EXISTS (
      SELECT 1
      FROM pg_catalog.jsonb_each_text(p_routes) AS e(k, v)
      WHERE e.k NOT IN ('home', 'pricing', 'docs', 'download', 'cart', 'contact', 'about', 'catalog')
        OR NOT public.qa_is_safe_staging_path(e.v)
    ),
    false
  );
$$;

-- Normalizes an owner-supplied route map: only fixed catalog keys, safe paths, and the
-- saved entry path always wins for "home".
CREATE OR REPLACE FUNCTION public.qa_normalize_staging_routes(p_routes jsonb, p_entry_path text)
RETURNS jsonb LANGUAGE plpgsql IMMUTABLE SET search_path = '' AS $$
DECLARE
  v_result jsonb := '{}'::jsonb;
  e record;
BEGIN
  IF NOT public.qa_is_safe_staging_path(p_entry_path) THEN
    RAISE EXCEPTION 'INVALID_REQUEST' USING ERRCODE = 'PT400';
  END IF;
  IF p_routes IS NULL THEN
    p_routes := '{}'::jsonb;
  END IF;
  IF NOT public.qa_staging_routes_valid(p_routes) THEN
    RAISE EXCEPTION 'INVALID_REQUEST' USING ERRCODE = 'PT400';
  END IF;

  FOR e IN SELECT key, value FROM pg_catalog.jsonb_each_text(p_routes) LOOP
    IF e.key <> 'home' THEN
      v_result := v_result || pg_catalog.jsonb_build_object(e.key, e.value);
    END IF;
  END LOOP;
  v_result := v_result || pg_catalog.jsonb_build_object('home', p_entry_path);
  RETURN v_result;
END; $$;

-- 2. Per-environment target fields with safe defaults and format/length constraints.
ALTER TABLE public.qa_test_environments
  ADD COLUMN IF NOT EXISTS entry_path text NOT NULL DEFAULT '/',
  ADD COLUMN IF NOT EXISTS entry_marker text NOT NULL DEFAULT '',
  ADD COLUMN IF NOT EXISTS routes_json jsonb NOT NULL DEFAULT '{}'::jsonb;

ALTER TABLE public.qa_test_environments
  ALTER COLUMN entry_path SET DEFAULT '/',
  ALTER COLUMN entry_marker SET DEFAULT '',
  ALTER COLUMN routes_json SET DEFAULT '{}'::jsonb;

ALTER TABLE public.qa_test_environments
  DROP CONSTRAINT IF EXISTS qa_test_environments_entry_path_check,
  DROP CONSTRAINT IF EXISTS qa_test_environments_entry_marker_check,
  DROP CONSTRAINT IF EXISTS qa_test_environments_routes_json_check;

ALTER TABLE public.qa_test_environments
  ADD CONSTRAINT qa_test_environments_entry_path_check CHECK (public.qa_is_safe_staging_path(entry_path)),
  ADD CONSTRAINT qa_test_environments_entry_marker_check CHECK (
    pg_catalog.length(entry_marker) <= 200 AND entry_marker !~ '[[:cntrl:]]'
  ),
  ADD CONSTRAINT qa_test_environments_routes_json_check CHECK (public.qa_staging_routes_valid(routes_json));

-- Backfill is additive; existing environments keep their owner, name, and URL.
UPDATE public.qa_test_environments
  SET entry_path = COALESCE(NULLIF(entry_path, ''), '/')
  WHERE entry_path IS NULL OR entry_path = '';
UPDATE public.qa_test_environments
  SET entry_marker = ''
  WHERE entry_marker IS NULL;
UPDATE public.qa_test_environments
  SET routes_json = pg_catalog.jsonb_build_object('home', entry_path)
  WHERE NOT public.qa_staging_routes_valid(routes_json);

-- The deployment registry no longer decides validity; stale statuses must not survive.
UPDATE public.qa_test_environments
  SET last_check_status = 'unchecked',
      last_check_message = '',
      last_checked_title = '',
      last_checked_at = NULL,
      updated_at = clock_timestamp()
  WHERE last_check_status = 'unregistered_target';

-- 3. Owner-only RLS for every operation. Writes stay RPC-only (no table write grants),
-- so limit/idempotency/normalization rules cannot be bypassed by direct PostgREST writes.
DROP POLICY IF EXISTS qa_test_environments_insert_owner ON public.qa_test_environments;
CREATE POLICY qa_test_environments_insert_owner ON public.qa_test_environments
  FOR INSERT TO authenticated
  WITH CHECK (
    owner_id = (SELECT auth.uid())
    AND EXISTS (SELECT 1 FROM public.qa_members WHERE user_id = (SELECT auth.uid()) AND active)
  );

DROP POLICY IF EXISTS qa_test_environments_update_owner ON public.qa_test_environments;
CREATE POLICY qa_test_environments_update_owner ON public.qa_test_environments
  FOR UPDATE TO authenticated
  USING (
    owner_id = (SELECT auth.uid())
    AND EXISTS (SELECT 1 FROM public.qa_members WHERE user_id = (SELECT auth.uid()) AND active)
  )
  WITH CHECK (
    owner_id = (SELECT auth.uid())
    AND EXISTS (SELECT 1 FROM public.qa_members WHERE user_id = (SELECT auth.uid()) AND active)
  );

DROP POLICY IF EXISTS qa_test_environments_delete_owner ON public.qa_test_environments;
CREATE POLICY qa_test_environments_delete_owner ON public.qa_test_environments
  FOR DELETE TO authenticated
  USING (
    owner_id = (SELECT auth.uid())
    AND EXISTS (SELECT 1 FROM public.qa_members WHERE user_id = (SELECT auth.uid()) AND active)
  );

REVOKE ALL ON public.qa_test_environments FROM PUBLIC, anon, authenticated;
GRANT SELECT ON public.qa_test_environments TO authenticated;

-- 4. Per-owner connection-check rate limit (10 per minute, DB-backed so it survives
-- serverless instances). Closed table: no direct grants.
CREATE TABLE IF NOT EXISTS public.qa_environment_check_events (
  event_id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  owner_id uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp()
);

CREATE INDEX IF NOT EXISTS qa_environment_check_events_owner_created
  ON public.qa_environment_check_events(owner_id, created_at DESC);

ALTER TABLE public.qa_environment_check_events ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.qa_environment_check_events FROM PUBLIC, anon, authenticated;

-- 5. Create/update/delete RPCs. Create keeps the 011 named-argument contract and adds
-- optional target fields, so older UI builds keep working.
DROP FUNCTION IF EXISTS public.qa_create_test_environment(text, text, text, boolean, uuid, text);

CREATE OR REPLACE FUNCTION public.qa_create_test_environment(
  p_name text,
  p_base_url text,
  p_origin_url text,
  p_set_default boolean,
  p_idempotency_key uuid,
  p_fingerprint text,
  p_entry_path text DEFAULT '/',
  p_entry_marker text DEFAULT '',
  p_routes_json jsonb DEFAULT '{}'::jsonb
) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE
  u uuid := public.qa_actor();
  existing_env public.qa_test_environments;
  created_env public.qa_test_environments;
  clean_name text := pg_catalog.btrim(COALESCE(p_name, ''));
  v_entry_path text := COALESCE(p_entry_path, '/');
  v_entry_marker text := pg_catalog.btrim(COALESCE(p_entry_marker, ''));
  v_routes jsonb;
  env_count integer;
  ts timestamptz := clock_timestamp();
BEGIN
  IF p_idempotency_key IS NULL
    OR pg_catalog.length(clean_name) NOT BETWEEN 1 AND 80
    OR p_base_url IS NULL OR pg_catalog.length(p_base_url) NOT BETWEEN 8 AND 2048
    OR p_base_url !~ '^https://[a-z0-9-]+(\.[a-z0-9-]+)+(/[A-Za-z0-9._~:/@!$&''()*+,;=%-]*)?$'
    OR p_origin_url IS NULL OR p_origin_url !~ '^https://[a-z0-9-]+(\.[a-z0-9-]+)+$'
    OR pg_catalog.lower(pg_catalog.substring(p_base_url, '^https://[^/]+')) <> pg_catalog.lower(p_origin_url)
    OR p_fingerprint IS NULL OR p_fingerprint !~ '^[0-9a-f]{64}$'
    OR NOT public.qa_is_safe_staging_path(v_entry_path)
    OR pg_catalog.length(v_entry_marker) > 200
    OR v_entry_marker ~ '[[:cntrl:]]' THEN
    RAISE EXCEPTION 'INVALID_REQUEST' USING ERRCODE = 'PT400';
  END IF;

  v_routes := public.qa_normalize_staging_routes(COALESCE(p_routes_json, '{}'::jsonb), v_entry_path);

  SELECT * INTO existing_env FROM public.qa_test_environments
    WHERE owner_id = u AND idempotency_key = p_idempotency_key FOR UPDATE;
  IF FOUND THEN
    IF existing_env.request_fingerprint IS DISTINCT FROM p_fingerprint THEN
      RAISE EXCEPTION 'IDEMPOTENCY_CONFLICT' USING ERRCODE = 'PT409';
    END IF;
    RETURN pg_catalog.jsonb_build_object('environment', pg_catalog.to_jsonb(existing_env), 'replay', true);
  END IF;

  IF EXISTS (
    SELECT 1 FROM public.qa_test_environments
    WHERE owner_id = u AND (pg_catalog.lower(name) = pg_catalog.lower(clean_name) OR base_url = p_base_url)
  ) THEN
    RAISE EXCEPTION 'ENVIRONMENT_CONFLICT' USING ERRCODE = 'PT409';
  END IF;

  SELECT pg_catalog.count(*) INTO env_count FROM public.qa_test_environments WHERE owner_id = u;
  IF env_count >= 20 THEN
    RAISE EXCEPTION 'ENVIRONMENT_LIMIT_REACHED' USING ERRCODE = 'PT409';
  END IF;

  IF COALESCE(p_set_default, true) THEN
    UPDATE public.qa_test_environments
      SET is_default = false, updated_at = ts
      WHERE owner_id = u AND is_default = true;
  END IF;

  INSERT INTO public.qa_test_environments (
    owner_id, name, base_url, origin_url, entry_path, entry_marker, routes_json,
    is_default, idempotency_key, request_fingerprint, created_at, updated_at
  ) VALUES (
    u, clean_name, p_base_url, pg_catalog.lower(p_origin_url), v_entry_path, v_entry_marker, v_routes,
    COALESCE(p_set_default, true), p_idempotency_key, p_fingerprint, ts, ts
  ) RETURNING * INTO created_env;

  RETURN pg_catalog.jsonb_build_object('environment', pg_catalog.to_jsonb(created_env), 'replay', false);
END; $$;

CREATE OR REPLACE FUNCTION public.qa_update_test_environment(
  p_environment_id uuid,
  p_name text DEFAULT NULL,
  p_base_url text DEFAULT NULL,
  p_origin_url text DEFAULT NULL,
  p_entry_path text DEFAULT NULL,
  p_entry_marker text DEFAULT NULL,
  p_routes_json jsonb DEFAULT NULL
) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE
  u uuid := public.qa_actor();
  target_env public.qa_test_environments;
  updated_env public.qa_test_environments;
  clean_name text;
  v_base_url text;
  v_origin_url text;
  v_entry_path text;
  v_entry_marker text;
  v_routes jsonb;
  ts timestamptz := clock_timestamp();
BEGIN
  IF p_environment_id IS NULL THEN
    RAISE EXCEPTION 'INVALID_REQUEST' USING ERRCODE = 'PT400';
  END IF;

  SELECT * INTO target_env FROM public.qa_test_environments
    WHERE owner_id = u AND environment_id = p_environment_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'ENVIRONMENT_NOT_FOUND' USING ERRCODE = 'PT404';
  END IF;

  clean_name := pg_catalog.btrim(COALESCE(p_name, target_env.name));
  v_base_url := COALESCE(p_base_url, target_env.base_url);
  v_origin_url := pg_catalog.lower(COALESCE(p_origin_url, target_env.origin_url));
  v_entry_path := COALESCE(p_entry_path, target_env.entry_path);
  v_entry_marker := pg_catalog.btrim(COALESCE(p_entry_marker, target_env.entry_marker));

  IF pg_catalog.length(clean_name) NOT BETWEEN 1 AND 80
    OR pg_catalog.length(v_base_url) NOT BETWEEN 8 AND 2048
    OR v_base_url !~ '^https://[a-z0-9-]+(\.[a-z0-9-]+)+(/[A-Za-z0-9._~:/@!$&''()*+,;=%-]*)?$'
    OR v_origin_url !~ '^https://[a-z0-9-]+(\.[a-z0-9-]+)+$'
    OR pg_catalog.lower(pg_catalog.substring(v_base_url, '^https://[^/]+')) <> v_origin_url
    OR NOT public.qa_is_safe_staging_path(v_entry_path)
    OR pg_catalog.length(v_entry_marker) > 200
    OR v_entry_marker ~ '[[:cntrl:]]' THEN
    RAISE EXCEPTION 'INVALID_REQUEST' USING ERRCODE = 'PT400';
  END IF;

  v_routes := public.qa_normalize_staging_routes(COALESCE(p_routes_json, target_env.routes_json), v_entry_path);

  IF EXISTS (
    SELECT 1 FROM public.qa_test_environments
    WHERE owner_id = u
      AND environment_id <> p_environment_id
      AND (pg_catalog.lower(name) = pg_catalog.lower(clean_name) OR base_url = v_base_url)
  ) THEN
    RAISE EXCEPTION 'ENVIRONMENT_CONFLICT' USING ERRCODE = 'PT409';
  END IF;

  UPDATE public.qa_test_environments
    SET name = clean_name,
        base_url = v_base_url,
        origin_url = v_origin_url,
        entry_path = v_entry_path,
        entry_marker = v_entry_marker,
        routes_json = v_routes,
        last_check_status = 'unchecked',
        last_check_message = '',
        last_checked_title = '',
        last_checked_at = NULL,
        updated_at = ts
    WHERE owner_id = u AND environment_id = p_environment_id
    RETURNING * INTO updated_env;

  RETURN pg_catalog.to_jsonb(updated_env);
END; $$;

CREATE OR REPLACE FUNCTION public.qa_delete_test_environment(
  p_environment_id uuid
) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE
  u uuid := public.qa_actor();
  target_env public.qa_test_environments;
  next_selected text := 'synthetic_fixture';
  ts timestamptz := clock_timestamp();
BEGIN
  IF p_environment_id IS NULL THEN
    RAISE EXCEPTION 'INVALID_REQUEST' USING ERRCODE = 'PT400';
  END IF;

  SELECT * INTO target_env FROM public.qa_test_environments
    WHERE owner_id = u AND environment_id = p_environment_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'ENVIRONMENT_NOT_FOUND' USING ERRCODE = 'PT404';
  END IF;

  IF EXISTS (SELECT 1 FROM public.qa_test_runs WHERE owner_id = u AND test_environment_id = p_environment_id)
    OR EXISTS (SELECT 1 FROM public.qa_bug_report_drafts WHERE owner_id = u AND test_environment_id = p_environment_id) THEN
    RAISE EXCEPTION 'ENVIRONMENT_IN_USE' USING ERRCODE = 'PT409';
  END IF;

  DELETE FROM public.qa_test_environments
    WHERE owner_id = u AND environment_id = p_environment_id;

  UPDATE public.qa_test_environments
    SET is_default = true, updated_at = ts
    WHERE owner_id = u
      AND environment_id = (
        SELECT environment_id FROM public.qa_test_environments
        WHERE owner_id = u
        ORDER BY created_at DESC, environment_id DESC
        LIMIT 1
      )
      AND NOT EXISTS (SELECT 1 FROM public.qa_test_environments WHERE owner_id = u AND is_default = true)
    RETURNING environment_id::text INTO next_selected;

  RETURN pg_catalog.jsonb_build_object(
    'deletedEnvironmentId', p_environment_id::text,
    'selectedEnvironmentId', COALESCE(next_selected, 'synthetic_fixture')
  );
END; $$;

CREATE OR REPLACE FUNCTION public.qa_reserve_environment_check(
  p_environment_id uuid
) RETURNS integer LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE
  u uuid := public.qa_actor();
  v_count integer;
  ts timestamptz := clock_timestamp();
BEGIN
  IF p_environment_id IS NULL THEN
    RAISE EXCEPTION 'INVALID_REQUEST' USING ERRCODE = 'PT400';
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM public.qa_test_environments
    WHERE owner_id = u AND environment_id = p_environment_id
  ) THEN
    RAISE EXCEPTION 'ENVIRONMENT_NOT_FOUND' USING ERRCODE = 'PT404';
  END IF;

  DELETE FROM public.qa_environment_check_events
    WHERE owner_id = u AND created_at < ts - interval '10 minutes';

  SELECT pg_catalog.count(*) INTO v_count
    FROM public.qa_environment_check_events
    WHERE owner_id = u AND created_at > ts - interval '1 minute';

  IF v_count >= 10 THEN
    RAISE EXCEPTION 'RATE_LIMITED' USING ERRCODE = 'PT429';
  END IF;

  INSERT INTO public.qa_environment_check_events (owner_id, created_at) VALUES (u, ts);
  RETURN v_count + 1;
END; $$;

-- 6. Minimal function grants.
REVOKE ALL ON FUNCTION public.qa_is_safe_staging_path(text),
  public.qa_staging_routes_valid(jsonb),
  public.qa_normalize_staging_routes(jsonb, text),
  public.qa_create_test_environment(text, text, text, boolean, uuid, text, text, text, jsonb),
  public.qa_update_test_environment(uuid, text, text, text, text, text, jsonb),
  public.qa_delete_test_environment(uuid),
  public.qa_reserve_environment_check(uuid)
  FROM PUBLIC, anon, authenticated;

GRANT EXECUTE ON FUNCTION public.qa_create_test_environment(text, text, text, boolean, uuid, text, text, text, jsonb),
  public.qa_update_test_environment(uuid, text, text, text, text, text, jsonb),
  public.qa_delete_test_environment(uuid),
  public.qa_reserve_environment_check(uuid)
  TO authenticated;

COMMIT;
