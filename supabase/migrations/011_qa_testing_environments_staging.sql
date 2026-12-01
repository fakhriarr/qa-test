-- Additive migration over 010_qa_testing_structured_actions.sql for owner-scoped saved HTTPS testing
-- environments, saved default environment selection, read-only entry-page connection check metadata,
-- and registered-staging read-only QA runner execution with closed lease provenance.
-- Preserves all existing 008/009/010 rows, owner-only RLS, idempotency, and synthetic fixture runs.
BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30s';

-- 1. Owner-scoped saved HTTPS testing environments (e.g., Unity Staging).
CREATE TABLE public.qa_test_environments (
  environment_id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  owner_id uuid NOT NULL,
  name text NOT NULL CHECK (length(trim(name)) BETWEEN 1 AND 80),
  base_url text NOT NULL CHECK (
    length(base_url) BETWEEN 8 AND 2048
    AND base_url ~ '^https://[a-z0-9-]+(\.[a-z0-9-]+)+(/[A-Za-z0-9._~:/@!$&''()*+,;=%-]*)?$'
  ),
  origin_url text NOT NULL CHECK (origin_url ~ '^https://[a-z0-9-]+(\.[a-z0-9-]+)+$'),
  is_default boolean NOT NULL DEFAULT false,
  last_check_status text NOT NULL DEFAULT 'unchecked' CHECK (
    last_check_status IN ('unchecked', 'ready', 'unregistered_target', 'connection_blocked')
  ),
  last_check_message text NOT NULL DEFAULT '' CHECK (length(last_check_message) <= 500),
  last_checked_title text NOT NULL DEFAULT '' CHECK (length(last_checked_title) <= 300),
  last_checked_at timestamptz,
  idempotency_key uuid,
  request_fingerprint text CHECK (request_fingerprint IS NULL OR request_fingerprint ~ '^[0-9a-f]{64}$'),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  UNIQUE (owner_id, base_url),
  UNIQUE (owner_id, idempotency_key)
);

CREATE UNIQUE INDEX qa_test_environments_owner_lower_name
  ON public.qa_test_environments(owner_id, lower(name));

CREATE UNIQUE INDEX qa_test_environments_one_default_per_owner
  ON public.qa_test_environments(owner_id) WHERE is_default = true;

CREATE INDEX qa_test_environments_owner_created
  ON public.qa_test_environments(owner_id, created_at DESC, environment_id DESC);

ALTER TABLE public.qa_test_environments ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.qa_test_environments FROM PUBLIC, anon, authenticated;
GRANT SELECT ON public.qa_test_environments TO authenticated;

CREATE POLICY qa_test_environments_read_owner ON public.qa_test_environments
  FOR SELECT TO authenticated
  USING (
    owner_id = (SELECT auth.uid())
    AND EXISTS (SELECT 1 FROM public.qa_members WHERE user_id = (SELECT auth.uid()) AND active)
  );

-- 2. Closed runner lease table for registered-staging execution (no direct SELECT/write grants).
CREATE TABLE public.qa_staging_run_leases (
  run_id uuid PRIMARY KEY REFERENCES public.qa_test_runs(run_id) ON DELETE CASCADE,
  owner_id uuid NOT NULL,
  token_hash text NOT NULL CHECK (token_hash ~ '^[0-9a-f]{64}$'),
  expires_at timestamptz NOT NULL,
  claimed_at timestamptz NOT NULL DEFAULT clock_timestamp()
);

ALTER TABLE public.qa_staging_run_leases ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.qa_staging_run_leases FROM PUBLIC, anon, authenticated;

-- 3. Extend qa_test_runs, qa_test_run_cases, and qa_bug_report_drafts additively.
ALTER TABLE public.qa_test_runs
  ADD COLUMN IF NOT EXISTS test_environment_id uuid REFERENCES public.qa_test_environments(environment_id),
  ADD COLUMN IF NOT EXISTS environment_name text NOT NULL DEFAULT 'Fixture Sintetis (Proyek)' CHECK (length(environment_name) BETWEEN 1 AND 120),
  ADD COLUMN IF NOT EXISTS environment_base_url text NOT NULL DEFAULT 'https://fixture.example.invalid' CHECK (length(environment_base_url) BETWEEN 8 AND 2048);

ALTER TABLE public.qa_test_runs
  DROP CONSTRAINT IF EXISTS qa_test_runs_mode_check,
  DROP CONSTRAINT IF EXISTS qa_test_runs_environment_check,
  DROP CONSTRAINT IF EXISTS qa_test_runs_env_consistency;

ALTER TABLE public.qa_test_runs
  ADD CONSTRAINT qa_test_runs_mode_check CHECK (mode IN ('limited_functional_fixture', 'registered_staging_readonly')),
  ADD CONSTRAINT qa_test_runs_environment_check CHECK (environment IN ('synthetic_fixture', 'registered_staging')),
  ADD CONSTRAINT qa_test_runs_env_consistency CHECK (
    (environment = 'synthetic_fixture' AND mode = 'limited_functional_fixture' AND test_environment_id IS NULL)
    OR
    (environment = 'registered_staging' AND mode = 'registered_staging_readonly' AND test_environment_id IS NOT NULL)
  );

ALTER TABLE public.qa_test_run_cases
  DROP CONSTRAINT IF EXISTS qa_test_run_cases_scenario_id_check;

ALTER TABLE public.qa_test_run_cases
  ADD CONSTRAINT qa_test_run_cases_scenario_id_check CHECK (
    scenario_id IS NULL OR scenario_id IN (
      'fixture_request_draft_validation',
      'fixture_scope_anchor_normalization',
      'fixture_csv_rfc4180_integrity',
      'fixture_access_notes_secret_guard',
      'fixture_empty_cart_assertion_sample',
      'fixture_structured_steps',
      'staging_entry_page_load',
      'staging_page_navigation_title',
      'staging_page_visible_text'
    )
  );

ALTER TABLE public.qa_bug_report_drafts
  ADD COLUMN IF NOT EXISTS test_environment_id uuid REFERENCES public.qa_test_environments(environment_id);

ALTER TABLE public.qa_bug_report_drafts
  DROP CONSTRAINT IF EXISTS qa_bug_report_drafts_environment_check,
  DROP CONSTRAINT IF EXISTS qa_bug_report_drafts_scenario_id_check;

ALTER TABLE public.qa_bug_report_drafts
  ADD CONSTRAINT qa_bug_report_drafts_environment_check CHECK (environment IN ('synthetic_fixture', 'registered_staging')),
  ADD CONSTRAINT qa_bug_report_drafts_scenario_id_check CHECK (scenario_id IN (
    'fixture_request_draft_validation',
    'fixture_scope_anchor_normalization',
    'fixture_csv_rfc4180_integrity',
    'fixture_access_notes_secret_guard',
    'fixture_empty_cart_assertion_sample',
    'fixture_structured_steps',
    'staging_entry_page_load',
    'staging_page_navigation_title',
    'staging_page_visible_text'
  ));

-- 4. Update scenario title lookup to recognize both synthetic fixture and fixed staging scenarios.
CREATE OR REPLACE FUNCTION public.qa_approved_fixture_scenario_title(p_scenario_id text)
RETURNS text LANGUAGE sql IMMUTABLE SET search_path = '' AS $$
  SELECT CASE p_scenario_id
    WHEN 'fixture_request_draft_validation' THEN 'Validasi draf & submit permintaan QA (fixture sintetis)'
    WHEN 'fixture_scope_anchor_normalization' THEN 'Normalisasi & deduplikasi URL anchor cakupan (fixture HTML sintetis)'
    WHEN 'fixture_csv_rfc4180_integrity' THEN 'Validasi integritas CSV RFC 4180 & penolakan non-CSV (fixture sintetis)'
    WHEN 'fixture_access_notes_secret_guard' THEN 'Guard penolakan pola kredensial pada catatan akses (fixture sintetis)'
    WHEN 'fixture_empty_cart_assertion_sample' THEN 'Simulasi kegagalan assertion banner keranjang kosong (fixture sintetis)'
    WHEN 'fixture_structured_steps' THEN 'Eksekusi langkah fungsional terstruktur (fixture proyek)'
    WHEN 'staging_entry_page_load' THEN 'Pemuatan halaman awal & judul staging terdaftar (baca-saja)'
    WHEN 'staging_page_navigation_title' THEN 'Navigasi rute tetap & verifikasi judul/heading staging (baca-saja)'
    WHEN 'staging_page_visible_text' THEN 'Navigasi rute tetap & verifikasi teks fungsional staging (baca-saja)'
    ELSE NULL
  END;
$$;

-- 5. Update private Bug Report draft linker to scope deduplication by test_environment_id when present.
DROP FUNCTION IF EXISTS public.qa_link_failure_bug_draft(uuid, uuid, uuid, text, text, text, text, text, text, text);

CREATE OR REPLACE FUNCTION public.qa_link_failure_bug_draft(
  p_owner uuid,
  p_run_id uuid,
  p_run_case_id uuid,
  p_environment text,
  p_case_key text,
  p_scenario_id text,
  p_case_title text,
  p_expected text,
  p_actual text,
  p_evidence text,
  p_test_environment_id uuid DEFAULT NULL
) RETURNS uuid LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE
  v_fp text;
  v_draft_id uuid;
  v_title text;
  v_env_scope text;
  v_inserted_link integer := 0;
BEGIN
  IF p_scenario_id IS NULL OR length(trim(COALESCE(p_evidence, ''))) = 0 THEN
    RETURN NULL;
  END IF;

  v_env_scope := CASE
    WHEN p_test_environment_id IS NOT NULL THEN p_environment || ':' || p_test_environment_id::text
    ELSE p_environment
  END;

  v_fp := encode(
    sha256(convert_to(v_env_scope || '|' || p_scenario_id || '|' || p_case_key || '|' || p_expected || '|' || p_actual, 'UTF8')),
    'hex'
  );
  v_title := left(format('[Draft] Kegagalan %s: %s', p_case_key, p_case_title), 300);

  INSERT INTO public.qa_bug_report_drafts (
    owner_id, fingerprint, status, environment, test_environment_id, case_key, scenario_id,
    title, expected_text, actual_text, evidence_summary,
    first_run_id, latest_run_id, occurrence_count
  ) VALUES (
    p_owner, v_fp, 'draft', p_environment, p_test_environment_id, p_case_key, p_scenario_id,
    v_title, left(p_expected, 1000), left(p_actual, 2000), left(p_evidence, 1000),
    p_run_id, p_run_id, 1
  )
  ON CONFLICT (owner_id, fingerprint) DO UPDATE
    SET
      latest_run_id = EXCLUDED.latest_run_id,
      updated_at = clock_timestamp()
  RETURNING bug_draft_id INTO v_draft_id;

  INSERT INTO public.qa_bug_report_draft_links (bug_draft_id, run_id, run_case_id, owner_id)
  VALUES (v_draft_id, p_run_id, p_run_case_id, p_owner)
  ON CONFLICT (run_case_id) DO NOTHING;

  GET DIAGNOSTICS v_inserted_link = ROW_COUNT;
  IF v_inserted_link > 0 THEN
    UPDATE public.qa_bug_report_drafts d
      SET occurrence_count = (SELECT count(*) FROM public.qa_bug_report_draft_links l WHERE l.bug_draft_id = d.bug_draft_id),
          updated_at = clock_timestamp()
      WHERE d.bug_draft_id = v_draft_id;
  END IF;

  RETURN v_draft_id;
END; $$;

-- 6. Owner-scoped RPCs for creating, selecting, and recording connection checks on saved environments.
CREATE OR REPLACE FUNCTION public.qa_create_test_environment(
  p_name text,
  p_base_url text,
  p_origin_url text,
  p_set_default boolean,
  p_idempotency_key uuid,
  p_fingerprint text
) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE
  u uuid := public.qa_actor();
  existing_env public.qa_test_environments;
  created_env public.qa_test_environments;
  clean_name text := trim(COALESCE(p_name, ''));
  env_count integer;
  ts timestamptz := clock_timestamp();
BEGIN
  IF p_idempotency_key IS NULL
    OR length(clean_name) NOT BETWEEN 1 AND 80
    OR p_base_url IS NULL OR length(p_base_url) NOT BETWEEN 8 AND 2048
    OR p_base_url !~ '^https://[a-z0-9-]+(\.[a-z0-9-]+)+(/[A-Za-z0-9._~:/@!$&''()*+,;=%-]*)?$'
    OR p_origin_url IS NULL OR p_origin_url !~ '^https://[a-z0-9-]+(\.[a-z0-9-]+)+$'
    OR p_fingerprint IS NULL OR p_fingerprint !~ '^[0-9a-f]{64}$' THEN
    RAISE EXCEPTION 'INVALID_REQUEST' USING ERRCODE = 'PT400';
  END IF;

  SELECT * INTO existing_env FROM public.qa_test_environments
    WHERE owner_id = u AND idempotency_key = p_idempotency_key FOR UPDATE;
  IF FOUND THEN
    IF existing_env.request_fingerprint IS DISTINCT FROM p_fingerprint THEN
      RAISE EXCEPTION 'IDEMPOTENCY_CONFLICT' USING ERRCODE = 'PT409';
    END IF;
    RETURN jsonb_build_object('environment', to_jsonb(existing_env), 'replay', true);
  END IF;

  IF EXISTS (
    SELECT 1 FROM public.qa_test_environments
    WHERE owner_id = u AND (lower(name) = lower(clean_name) OR base_url = p_base_url)
  ) THEN
    RAISE EXCEPTION 'ENVIRONMENT_CONFLICT' USING ERRCODE = 'PT409';
  END IF;

  SELECT count(*) INTO env_count FROM public.qa_test_environments WHERE owner_id = u;
  IF env_count >= 20 THEN
    RAISE EXCEPTION 'ENVIRONMENT_LIMIT_REACHED' USING ERRCODE = 'PT409';
  END IF;

  IF COALESCE(p_set_default, true) THEN
    UPDATE public.qa_test_environments
      SET is_default = false, updated_at = ts
      WHERE owner_id = u AND is_default = true;
  END IF;

  INSERT INTO public.qa_test_environments (
    owner_id, name, base_url, origin_url, is_default,
    idempotency_key, request_fingerprint, created_at, updated_at
  ) VALUES (
    u, clean_name, p_base_url, lower(p_origin_url), COALESCE(p_set_default, true),
    p_idempotency_key, p_fingerprint, ts, ts
  ) RETURNING * INTO created_env;

  RETURN jsonb_build_object('environment', to_jsonb(created_env), 'replay', false);
END; $$;

CREATE OR REPLACE FUNCTION public.qa_select_test_environment(
  p_environment_id text
) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE
  u uuid := public.qa_actor();
  v_uuid uuid;
  target_env public.qa_test_environments;
  ts timestamptz := clock_timestamp();
BEGIN
  IF p_environment_id IS NULL OR length(trim(p_environment_id)) = 0 THEN
    RAISE EXCEPTION 'INVALID_REQUEST' USING ERRCODE = 'PT400';
  END IF;

  IF trim(p_environment_id) = 'synthetic_fixture' THEN
    UPDATE public.qa_test_environments
      SET is_default = false, updated_at = ts
      WHERE owner_id = u AND is_default = true;
    RETURN jsonb_build_object('selectedEnvironmentId', 'synthetic_fixture');
  END IF;

  BEGIN
    v_uuid := trim(p_environment_id)::uuid;
  EXCEPTION WHEN OTHERS THEN
    RAISE EXCEPTION 'INVALID_REQUEST' USING ERRCODE = 'PT400';
  END;

  SELECT * INTO target_env FROM public.qa_test_environments
    WHERE owner_id = u AND environment_id = v_uuid FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'ENVIRONMENT_NOT_FOUND' USING ERRCODE = 'PT404';
  END IF;

  UPDATE public.qa_test_environments
    SET is_default = false, updated_at = ts
    WHERE owner_id = u AND is_default = true AND environment_id <> v_uuid;

  UPDATE public.qa_test_environments
    SET is_default = true, updated_at = ts
    WHERE owner_id = u AND environment_id = v_uuid
    RETURNING * INTO target_env;

  RETURN jsonb_build_object('selectedEnvironmentId', target_env.environment_id::text, 'environment', to_jsonb(target_env));
END; $$;

CREATE OR REPLACE FUNCTION public.qa_record_environment_check(
  p_environment_id uuid,
  p_status text,
  p_message text,
  p_title text DEFAULT ''
) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE
  u uuid := public.qa_actor();
  updated_env public.qa_test_environments;
  ts timestamptz := clock_timestamp();
BEGIN
  IF p_environment_id IS NULL
    OR p_status IS NULL
    OR p_status NOT IN ('ready', 'unregistered_target', 'connection_blocked') THEN
    RAISE EXCEPTION 'INVALID_REQUEST' USING ERRCODE = 'PT400';
  END IF;

  UPDATE public.qa_test_environments
    SET
      last_check_status = p_status,
      last_check_message = left(COALESCE(p_message, ''), 500),
      last_checked_title = left(COALESCE(p_title, ''), 300),
      last_checked_at = ts,
      updated_at = ts
    WHERE owner_id = u AND environment_id = p_environment_id
    RETURNING * INTO updated_env;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'ENVIRONMENT_NOT_FOUND' USING ERRCODE = 'PT404';
  END IF;

  RETURN to_jsonb(updated_env);
END; $$;

-- 7. Update run creation RPCs to support optional p_test_environment_id while keeping 008/009/010 calls intact.
DROP FUNCTION IF EXISTS public.qa_create_uploaded_test_run(text, integer, text, text, uuid, text, text, jsonb);

CREATE OR REPLACE FUNCTION public.qa_create_uploaded_test_run(
  p_file_name text,
  p_size_bytes integer,
  p_sha256 text,
  p_raw_csv text,
  p_idempotency_key uuid,
  p_fingerprint text,
  p_note text DEFAULT '',
  p_cases jsonb DEFAULT '[]'::jsonb,
  p_test_environment_id uuid DEFAULT NULL
) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE
  u uuid := public.qa_actor();
  existing_run public.qa_test_runs;
  existing_cases jsonb;
  src public.qa_testing_csv_sources;
  env_row public.qa_test_environments;
  created_run public.qa_test_runs;
  created_cases jsonb;
  case_count integer;
  rec jsonb;
  idx integer := 0;
  v_mode text := 'limited_functional_fixture';
  v_env text := 'synthetic_fixture';
  v_env_name text := 'Fixture Sintetis (Proyek)';
  v_env_url text := 'https://fixture.example.invalid';
  v_scenario_id text;
  v_scenario_title text;
  v_action_plan jsonb;
  ts timestamptz := clock_timestamp();
BEGIN
  IF p_idempotency_key IS NULL
    OR p_file_name IS NULL OR p_file_name !~ '^[A-Za-z0-9][A-Za-z0-9_. -]{0,119}$' OR lower(p_file_name) NOT LIKE '%.csv'
    OR p_size_bytes IS NULL OR p_size_bytes NOT BETWEEN 1 AND 524288
    OR p_sha256 IS NULL OR p_sha256 !~ '^[0-9a-f]{64}$'
    OR p_raw_csv IS NULL OR length(p_raw_csv) NOT BETWEEN 1 AND 524288
    OR p_fingerprint IS NULL OR p_fingerprint !~ '^[0-9a-f]{64}$'
    OR p_note IS NULL OR length(p_note) > 500
    OR p_cases IS NULL OR jsonb_typeof(p_cases) <> 'array' THEN
    RAISE EXCEPTION 'INVALID_REQUEST' USING ERRCODE = 'PT400';
  END IF;

  case_count := jsonb_array_length(p_cases);
  IF case_count < 1 OR case_count > 200 THEN
    RAISE EXCEPTION 'INVALID_REQUEST' USING ERRCODE = 'PT400';
  END IF;

  SELECT * INTO existing_run FROM public.qa_test_runs
    WHERE owner_id = u AND idempotency_key = p_idempotency_key FOR UPDATE;
  IF FOUND THEN
    IF existing_run.request_fingerprint IS DISTINCT FROM p_fingerprint THEN
      RAISE EXCEPTION 'IDEMPOTENCY_CONFLICT' USING ERRCODE = 'PT409';
    END IF;
    SELECT COALESCE(jsonb_agg(to_jsonb(c) ORDER BY c.case_index ASC), '[]'::jsonb)
      INTO existing_cases FROM public.qa_test_run_cases c WHERE c.run_id = existing_run.run_id;
    RETURN jsonb_build_object('run', to_jsonb(existing_run), 'cases', existing_cases, 'replay', true);
  END IF;

  IF p_test_environment_id IS NOT NULL THEN
    SELECT * INTO env_row FROM public.qa_test_environments
      WHERE owner_id = u AND environment_id = p_test_environment_id FOR UPDATE;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'ENVIRONMENT_NOT_FOUND' USING ERRCODE = 'PT404';
    END IF;
    v_mode := 'registered_staging_readonly';
    v_env := 'registered_staging';
    v_env_name := env_row.name;
    v_env_url := env_row.base_url;

    UPDATE public.qa_test_environments
      SET is_default = false, updated_at = ts
      WHERE owner_id = u AND is_default = true AND environment_id <> env_row.environment_id;
    UPDATE public.qa_test_environments
      SET is_default = true, updated_at = ts
      WHERE owner_id = u AND environment_id = env_row.environment_id;
  ELSE
    UPDATE public.qa_test_environments
      SET is_default = false, updated_at = ts
      WHERE owner_id = u AND is_default = true;
  END IF;

  INSERT INTO public.qa_testing_csv_sources (
    owner_id, file_name, size_bytes, sha256, row_count, raw_csv, document_status
  ) VALUES (
    u, p_file_name, p_size_bytes, p_sha256, case_count, p_raw_csv, 'draft'
  )
  ON CONFLICT (owner_id, sha256, file_name) DO NOTHING;

  SELECT * INTO src FROM public.qa_testing_csv_sources
    WHERE owner_id = u AND sha256 = p_sha256 AND file_name = p_file_name;

  INSERT INTO public.qa_test_runs (
    owner_id, source_kind, csv_source_id,
    version_number, file_name, file_sha256,
    mode, environment, test_environment_id, environment_name, environment_base_url,
    idempotency_key, request_fingerprint, note, total_cases
  ) VALUES (
    u, 'uploaded_csv', src.source_id,
    1, src.file_name, src.sha256,
    v_mode, v_env, p_test_environment_id, v_env_name, v_env_url,
    p_idempotency_key, p_fingerprint, p_note, case_count
  ) RETURNING * INTO created_run;

  FOR rec IN SELECT * FROM jsonb_array_elements(p_cases) LOOP
    v_scenario_id := NULLIF(COALESCE(rec->>'scenarioId', ''), '');
    IF v_scenario_id IS NOT NULL THEN
      v_scenario_title := public.qa_approved_fixture_scenario_title(v_scenario_id);
      IF v_scenario_title IS NULL THEN
        RAISE EXCEPTION 'INVALID_REQUEST' USING ERRCODE = 'PT400';
      END IF;
      IF v_env = 'synthetic_fixture' AND v_scenario_id LIKE 'staging_%' THEN
        RAISE EXCEPTION 'INVALID_REQUEST' USING ERRCODE = 'PT400';
      END IF;
      IF v_env = 'registered_staging' AND v_scenario_id NOT LIKE 'staging_%' THEN
        RAISE EXCEPTION 'INVALID_REQUEST' USING ERRCODE = 'PT400';
      END IF;
    ELSE
      v_scenario_title := '';
    END IF;

    v_action_plan := CASE
      WHEN v_scenario_id = 'fixture_structured_steps' AND jsonb_typeof(rec->'actionPlan') = 'object' THEN rec->'actionPlan'
      WHEN v_scenario_id LIKE 'staging_%' AND jsonb_typeof(rec->'stagingPlan') = 'object' THEN rec->'stagingPlan'
      ELSE NULL
    END;

    INSERT INTO public.qa_test_run_cases (
      run_id, owner_id, case_index, case_key, case_title,
      reference_expected, scenario_id, scenario_title, skip_requested,
      action_plan, translation_reason,
      status, expected_text, actual_text, block_reason, evidence_summary
    ) VALUES (
      created_run.run_id, u, idx,
      rec->>'caseKey',
      rec->>'caseTitle',
      COALESCE(rec->>'referenceExpected', ''),
      v_scenario_id,
      v_scenario_title,
      COALESCE((rec->>'skipRequested')::boolean, false),
      v_action_plan,
      left(COALESCE(rec->>'translationReason', ''), 500),
      'pending',
      COALESCE(rec->>'referenceExpected', ''),
      '',
      '',
      ''
    );
    idx := idx + 1;
  END LOOP;

  SELECT COALESCE(jsonb_agg(to_jsonb(c) ORDER BY c.case_index ASC), '[]'::jsonb)
    INTO created_cases FROM public.qa_test_run_cases c WHERE c.run_id = created_run.run_id;
  RETURN jsonb_build_object('run', to_jsonb(created_run), 'cases', created_cases, 'replay', false);
END; $$;

DROP FUNCTION IF EXISTS public.qa_create_test_run(uuid, uuid, uuid, uuid, text, text, jsonb);

CREATE OR REPLACE FUNCTION public.qa_create_test_run(
  p_job uuid,
  p_deliverable uuid,
  p_version uuid,
  p_idempotency_key uuid,
  p_fingerprint text,
  p_note text DEFAULT '',
  p_cases jsonb DEFAULT '[]'::jsonb,
  p_test_environment_id uuid DEFAULT NULL
) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE
  u uuid := public.qa_actor();
  existing_run public.qa_test_runs;
  existing_cases jsonb;
  v public.qa_artifact_versions;
  env_row public.qa_test_environments;
  created_run public.qa_test_runs;
  created_cases jsonb;
  case_count integer;
  rec jsonb;
  idx integer := 0;
  v_mode text := 'limited_functional_fixture';
  v_env text := 'synthetic_fixture';
  v_env_name text := 'Fixture Sintetis (Proyek)';
  v_env_url text := 'https://fixture.example.invalid';
  v_scenario_id text;
  v_scenario_title text;
  v_action_plan jsonb;
  ts timestamptz := clock_timestamp();
BEGIN
  IF p_idempotency_key IS NULL
    OR p_fingerprint IS NULL OR p_fingerprint !~ '^[0-9a-f]{64}$'
    OR p_note IS NULL OR length(p_note) > 500
    OR p_cases IS NULL OR jsonb_typeof(p_cases) <> 'array' THEN
    RAISE EXCEPTION 'INVALID_REQUEST' USING ERRCODE = 'PT400';
  END IF;

  case_count := jsonb_array_length(p_cases);
  IF case_count < 1 OR case_count > 200 THEN
    RAISE EXCEPTION 'INVALID_REQUEST' USING ERRCODE = 'PT400';
  END IF;

  SELECT * INTO existing_run FROM public.qa_test_runs
    WHERE owner_id = u AND idempotency_key = p_idempotency_key FOR UPDATE;
  IF FOUND THEN
    IF existing_run.request_fingerprint IS DISTINCT FROM p_fingerprint THEN
      RAISE EXCEPTION 'IDEMPOTENCY_CONFLICT' USING ERRCODE = 'PT409';
    END IF;
    SELECT COALESCE(jsonb_agg(to_jsonb(c) ORDER BY c.case_index ASC), '[]'::jsonb)
      INTO existing_cases FROM public.qa_test_run_cases c WHERE c.run_id = existing_run.run_id;
    RETURN jsonb_build_object('run', to_jsonb(existing_run), 'cases', existing_cases, 'replay', true);
  END IF;

  IF p_test_environment_id IS NOT NULL THEN
    SELECT * INTO env_row FROM public.qa_test_environments
      WHERE owner_id = u AND environment_id = p_test_environment_id FOR UPDATE;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'ENVIRONMENT_NOT_FOUND' USING ERRCODE = 'PT404';
    END IF;
    v_mode := 'registered_staging_readonly';
    v_env := 'registered_staging';
    v_env_name := env_row.name;
    v_env_url := env_row.base_url;

    UPDATE public.qa_test_environments
      SET is_default = false, updated_at = ts
      WHERE owner_id = u AND is_default = true AND environment_id <> env_row.environment_id;
    UPDATE public.qa_test_environments
      SET is_default = true, updated_at = ts
      WHERE owner_id = u AND environment_id = env_row.environment_id;
  END IF;

  SELECT av.* INTO v
    FROM public.qa_artifact_versions av
    JOIN public.qa_artifacts a ON a.deliverable_id = av.deliverable_id
    WHERE av.owner_id = u
      AND av.job_id = p_job
      AND av.deliverable_id = p_deliverable
      AND av.version_id = p_version
      AND av.ready_at IS NOT NULL
      AND a.kind = 'test_case';
  IF NOT FOUND THEN
    RAISE EXCEPTION 'ARTIFACT_NOT_FOUND' USING ERRCODE = 'PT404';
  END IF;

  INSERT INTO public.qa_test_runs (
    owner_id, source_kind, job_id, execution_id, deliverable_id, version_id,
    version_number, file_name, file_sha256,
    mode, environment, test_environment_id, environment_name, environment_base_url,
    idempotency_key, request_fingerprint, note, total_cases
  ) VALUES (
    u, 'job_version', v.job_id, v.execution_id, v.deliverable_id, v.version_id,
    v.version_number, v.file_name, v.sha256,
    v_mode, v_env, p_test_environment_id, v_env_name, v_env_url,
    p_idempotency_key, p_fingerprint, p_note, case_count
  ) RETURNING * INTO created_run;

  FOR rec IN SELECT * FROM jsonb_array_elements(p_cases) LOOP
    v_scenario_id := NULLIF(COALESCE(rec->>'scenarioId', ''), '');
    IF v_scenario_id IS NOT NULL THEN
      v_scenario_title := public.qa_approved_fixture_scenario_title(v_scenario_id);
      IF v_scenario_title IS NULL THEN
        RAISE EXCEPTION 'INVALID_REQUEST' USING ERRCODE = 'PT400';
      END IF;
      IF v_env = 'synthetic_fixture' AND v_scenario_id LIKE 'staging_%' THEN
        RAISE EXCEPTION 'INVALID_REQUEST' USING ERRCODE = 'PT400';
      END IF;
      IF v_env = 'registered_staging' AND v_scenario_id NOT LIKE 'staging_%' THEN
        RAISE EXCEPTION 'INVALID_REQUEST' USING ERRCODE = 'PT400';
      END IF;
    ELSE
      v_scenario_title := '';
    END IF;

    v_action_plan := CASE
      WHEN v_scenario_id = 'fixture_structured_steps' AND jsonb_typeof(rec->'actionPlan') = 'object' THEN rec->'actionPlan'
      WHEN v_scenario_id LIKE 'staging_%' AND jsonb_typeof(rec->'stagingPlan') = 'object' THEN rec->'stagingPlan'
      ELSE NULL
    END;

    INSERT INTO public.qa_test_run_cases (
      run_id, owner_id, case_index, case_key, case_title,
      reference_expected, scenario_id, scenario_title, skip_requested,
      action_plan, translation_reason,
      status, expected_text, actual_text, block_reason, evidence_summary
    ) VALUES (
      created_run.run_id, u, idx,
      rec->>'caseKey',
      rec->>'caseTitle',
      COALESCE(rec->>'referenceExpected', ''),
      v_scenario_id,
      v_scenario_title,
      COALESCE((rec->>'skipRequested')::boolean, false),
      v_action_plan,
      left(COALESCE(rec->>'translationReason', ''), 500),
      'pending',
      COALESCE(rec->>'referenceExpected', ''),
      '',
      '',
      ''
    );
    idx := idx + 1;
  END LOOP;

  SELECT COALESCE(jsonb_agg(to_jsonb(c) ORDER BY c.case_index ASC), '[]'::jsonb)
    INTO created_cases FROM public.qa_test_run_cases c WHERE c.run_id = created_run.run_id;
  RETURN jsonb_build_object('run', to_jsonb(created_run), 'cases', created_cases, 'replay', false);
END; $$;

-- 8. Guard qa_execute_testing_run so it strictly executes synthetic_fixture runs.
CREATE OR REPLACE FUNCTION public.qa_execute_testing_run(
  p_run uuid
) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE
  u uuid := public.qa_actor();
  r public.qa_test_runs;
  c public.qa_test_run_cases;
  outcome jsonb;
  ts_start timestamptz := clock_timestamp();
  ts_end timestamptz;
  c_passed integer := 0;
  c_failed integer := 0;
  c_blocked integer := 0;
  c_skipped integer := 0;
  case_rows jsonb;
  bug_rows jsonb;
  v_block_reason text;
BEGIN
  SELECT * INTO r FROM public.qa_test_runs
    WHERE owner_id = u AND run_id = p_run FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'TEST_RUN_NOT_FOUND' USING ERRCODE = 'PT404';
  END IF;

  IF r.environment <> 'synthetic_fixture' THEN
    RAISE EXCEPTION 'INVALID_REQUEST' USING ERRCODE = 'PT400';
  END IF;

  IF r.status IN ('completed', 'failed') THEN
    SELECT COALESCE(jsonb_agg(
      to_jsonb(rc) || jsonb_build_object('bug_draft_id', l.bug_draft_id)
      ORDER BY rc.case_index ASC
    ), '[]'::jsonb)
      INTO case_rows
      FROM public.qa_test_run_cases rc
      LEFT JOIN public.qa_bug_report_draft_links l ON l.run_case_id = rc.run_case_id
      WHERE rc.run_id = r.run_id;
    SELECT COALESCE(jsonb_agg(DISTINCT to_jsonb(d)), '[]'::jsonb)
      INTO bug_rows
      FROM public.qa_bug_report_drafts d
      JOIN public.qa_bug_report_draft_links l ON l.bug_draft_id = d.bug_draft_id
      WHERE l.run_id = r.run_id AND d.owner_id = u;
    RETURN jsonb_build_object('run', to_jsonb(r), 'cases', case_rows, 'bugDrafts', bug_rows, 'replay', true);
  END IF;

  IF r.status = 'running' AND r.lease_expires_at IS NOT NULL AND r.lease_expires_at > ts_start THEN
    RAISE EXCEPTION 'TEST_RUN_IN_PROGRESS' USING ERRCODE = 'PT409';
  END IF;

  UPDATE public.qa_test_runs
    SET
      status = 'running',
      lease_expires_at = ts_start + interval '30 seconds',
      started_at = COALESCE(started_at, ts_start),
      updated_at = ts_start
    WHERE run_id = r.run_id RETURNING * INTO r;

  FOR c IN
    SELECT * FROM public.qa_test_run_cases
    WHERE run_id = r.run_id AND owner_id = u
    ORDER BY case_index ASC
    FOR UPDATE
  LOOP
    IF c.scenario_id = 'fixture_structured_steps' THEN
      outcome := public.qa_execute_structured_fixture_plan(
        c.action_plan,
        c.skip_requested,
        c.reference_expected,
        c.translation_reason
      );
    ELSE
      outcome := public.qa_run_approved_fixture_scenario(
        c.scenario_id,
        c.skip_requested,
        c.reference_expected
      );
    END IF;

    v_block_reason := COALESCE(outcome->>'blockReason', '');
    IF (outcome->>'status') = 'blocked' AND length(trim(COALESCE(c.translation_reason, ''))) > 0 THEN
      v_block_reason := c.translation_reason;
    END IF;

    UPDATE public.qa_test_run_cases
      SET
        status = outcome->>'status',
        scenario_title = COALESCE(outcome->>'scenarioTitle', ''),
        expected_text = COALESCE(outcome->>'expected', ''),
        actual_text = COALESCE(outcome->>'actual', ''),
        evidence_summary = COALESCE(outcome->>'evidenceSummary', ''),
        block_reason = v_block_reason,
        duration_ms = (outcome->>'durationMs')::integer,
        started_at = (outcome->>'startedAt')::timestamptz,
        finished_at = (outcome->>'finishedAt')::timestamptz
      WHERE run_case_id = c.run_case_id;

    IF (outcome->>'status') = 'failed' AND length(trim(COALESCE(outcome->>'evidenceSummary', ''))) > 0 THEN
      PERFORM public.qa_link_failure_bug_draft(
        u, r.run_id, c.run_case_id, r.environment,
        c.case_key, c.scenario_id, c.case_title,
        COALESCE(outcome->>'expected', ''), COALESCE(outcome->>'actual', ''),
        COALESCE(outcome->>'evidenceSummary', ''), NULL
      );
    END IF;
  END LOOP;

  SELECT
    COUNT(*) FILTER (WHERE status = 'passed'),
    COUNT(*) FILTER (WHERE status = 'failed'),
    COUNT(*) FILTER (WHERE status = 'blocked'),
    COUNT(*) FILTER (WHERE status = 'skipped')
  INTO c_passed, c_failed, c_blocked, c_skipped
  FROM public.qa_test_run_cases
  WHERE run_id = r.run_id;

  ts_end := clock_timestamp();
  UPDATE public.qa_test_runs
    SET
      status = 'completed',
      lease_expires_at = NULL,
      passed_cases = c_passed,
      failed_cases = c_failed,
      blocked_cases = c_blocked,
      skipped_cases = c_skipped,
      finished_at = ts_end,
      updated_at = ts_end
    WHERE run_id = r.run_id RETURNING * INTO r;

  SELECT COALESCE(jsonb_agg(
    to_jsonb(rc) || jsonb_build_object('bug_draft_id', l.bug_draft_id)
    ORDER BY rc.case_index ASC
  ), '[]'::jsonb)
    INTO case_rows
    FROM public.qa_test_run_cases rc
    LEFT JOIN public.qa_bug_report_draft_links l ON l.run_case_id = rc.run_case_id
    WHERE rc.run_id = r.run_id;
  SELECT COALESCE(jsonb_agg(DISTINCT to_jsonb(d)), '[]'::jsonb)
    INTO bug_rows
    FROM public.qa_bug_report_drafts d
    JOIN public.qa_bug_report_draft_links l ON l.bug_draft_id = d.bug_draft_id
    WHERE l.run_id = r.run_id AND d.owner_id = u;

  RETURN jsonb_build_object('run', to_jsonb(r), 'cases', case_rows, 'bugDrafts', bug_rows, 'replay', false);
END; $$;

-- Provision only the SHA-256 digest of the server runner credential out of band.
CREATE TABLE public.qa_staging_runner_credentials (
  secret_digest text PRIMARY KEY CHECK (secret_digest ~ '^[0-9a-f]{64}$')
);
ALTER TABLE public.qa_staging_runner_credentials ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.qa_staging_runner_credentials FROM PUBLIC, anon, authenticated;

-- 9. Claim & finalize RPCs for registered_staging runs using closed lease capability hash.
CREATE OR REPLACE FUNCTION public.qa_claim_staging_testing_run(
  p_run uuid,
  p_runner_token_hash text,
  p_runner_secret text
) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE
  u uuid := public.qa_actor();
  r public.qa_test_runs;
  env_row public.qa_test_environments;
  case_rows jsonb;
  bug_rows jsonb;
  ts timestamptz := clock_timestamp();
  v_expires timestamptz := ts + interval '90 seconds';
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM public.qa_staging_runner_credentials
    WHERE secret_digest = encode(sha256(convert_to(p_runner_secret, 'UTF8')), 'hex')
  ) THEN
    RAISE EXCEPTION 'UNAUTHORIZED_RUNNER' USING ERRCODE = 'PT401';
  END IF;
  IF p_run IS NULL OR p_runner_token_hash IS NULL OR p_runner_token_hash !~ '^[0-9a-f]{64}$' THEN
    RAISE EXCEPTION 'INVALID_REQUEST' USING ERRCODE = 'PT400';
  END IF;

  SELECT * INTO r FROM public.qa_test_runs
    WHERE owner_id = u AND run_id = p_run FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'TEST_RUN_NOT_FOUND' USING ERRCODE = 'PT404';
  END IF;

  IF r.environment <> 'registered_staging' OR r.test_environment_id IS NULL THEN
    RAISE EXCEPTION 'INVALID_REQUEST' USING ERRCODE = 'PT400';
  END IF;

  IF r.status IN ('completed', 'failed') THEN
    SELECT COALESCE(jsonb_agg(
      to_jsonb(rc) || jsonb_build_object('bug_draft_id', l.bug_draft_id)
      ORDER BY rc.case_index ASC
    ), '[]'::jsonb)
      INTO case_rows
      FROM public.qa_test_run_cases rc
      LEFT JOIN public.qa_bug_report_draft_links l ON l.run_case_id = rc.run_case_id
      WHERE rc.run_id = r.run_id;
    SELECT COALESCE(jsonb_agg(DISTINCT to_jsonb(d)), '[]'::jsonb)
      INTO bug_rows
      FROM public.qa_bug_report_drafts d
      JOIN public.qa_bug_report_draft_links l ON l.bug_draft_id = d.bug_draft_id
      WHERE l.run_id = r.run_id AND d.owner_id = u;
    RETURN jsonb_build_object('run', to_jsonb(r), 'cases', case_rows, 'bugDrafts', bug_rows, 'replay', true, 'claimed', false);
  END IF;

  IF r.status = 'running' AND r.lease_expires_at IS NOT NULL AND r.lease_expires_at > ts THEN
    RAISE EXCEPTION 'TEST_RUN_IN_PROGRESS' USING ERRCODE = 'PT409';
  END IF;

  SELECT * INTO env_row FROM public.qa_test_environments
    WHERE owner_id = u AND environment_id = r.test_environment_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'ENVIRONMENT_NOT_FOUND' USING ERRCODE = 'PT404';
  END IF;

  UPDATE public.qa_test_runs
    SET
      status = 'running',
      lease_expires_at = v_expires,
      started_at = COALESCE(started_at, ts),
      updated_at = ts
    WHERE run_id = r.run_id RETURNING * INTO r;

  INSERT INTO public.qa_staging_run_leases (run_id, owner_id, token_hash, expires_at, claimed_at)
  VALUES (r.run_id, u, p_runner_token_hash, v_expires, ts)
  ON CONFLICT (run_id) DO UPDATE
    SET token_hash = EXCLUDED.token_hash, expires_at = EXCLUDED.expires_at, claimed_at = EXCLUDED.claimed_at;

  SELECT COALESCE(jsonb_agg(to_jsonb(rc) ORDER BY rc.case_index ASC), '[]'::jsonb)
    INTO case_rows FROM public.qa_test_run_cases rc WHERE rc.run_id = r.run_id;

  RETURN jsonb_build_object(
    'run', to_jsonb(r),
    'environment', to_jsonb(env_row),
    'cases', case_rows,
    'replay', false,
    'claimed', true
  );
END; $$;

CREATE OR REPLACE FUNCTION public.qa_complete_staging_testing_run(
  p_run uuid,
  p_runner_token text,
  p_results jsonb
) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE
  u uuid := public.qa_actor();
  r public.qa_test_runs;
  lease public.qa_staging_run_leases;
  c public.qa_test_run_cases;
  item jsonb;
  by_key jsonb := '{}'::jsonb;
  v_token_hash text;
  v_status text;
  v_scenario_id text;
  v_scenario_title text;
  v_expected text;
  v_actual text;
  v_evidence text;
  v_block_reason text;
  v_duration integer;
  v_started timestamptz;
  v_finished timestamptz;
  ts_now timestamptz := clock_timestamp();
  c_passed integer := 0;
  c_failed integer := 0;
  c_blocked integer := 0;
  c_skipped integer := 0;
  case_rows jsonb;
  bug_rows jsonb;
BEGIN
  IF p_run IS NULL
    OR p_runner_token IS NULL OR p_runner_token !~ '^[0-9a-f]{64}$'
    OR p_results IS NULL OR jsonb_typeof(p_results) <> 'array' THEN
    RAISE EXCEPTION 'INVALID_REQUEST' USING ERRCODE = 'PT400';
  END IF;

  SELECT * INTO r FROM public.qa_test_runs
    WHERE owner_id = u AND run_id = p_run FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'TEST_RUN_NOT_FOUND' USING ERRCODE = 'PT404';
  END IF;

  IF r.status IN ('completed', 'failed') THEN
    SELECT COALESCE(jsonb_agg(
      to_jsonb(rc) || jsonb_build_object('bug_draft_id', l.bug_draft_id)
      ORDER BY rc.case_index ASC
    ), '[]'::jsonb)
      INTO case_rows
      FROM public.qa_test_run_cases rc
      LEFT JOIN public.qa_bug_report_draft_links l ON l.run_case_id = rc.run_case_id
      WHERE rc.run_id = r.run_id;
    SELECT COALESCE(jsonb_agg(DISTINCT to_jsonb(d)), '[]'::jsonb)
      INTO bug_rows
      FROM public.qa_bug_report_drafts d
      JOIN public.qa_bug_report_draft_links l ON l.bug_draft_id = d.bug_draft_id
      WHERE l.run_id = r.run_id AND d.owner_id = u;
    RETURN jsonb_build_object('run', to_jsonb(r), 'cases', case_rows, 'bugDrafts', bug_rows, 'replay', true);
  END IF;

  IF r.environment <> 'registered_staging' OR r.status <> 'running' THEN
    RAISE EXCEPTION 'TEST_RUN_NOT_RUNNING' USING ERRCODE = 'PT409';
  END IF;

  SELECT * INTO lease FROM public.qa_staging_run_leases
    WHERE run_id = r.run_id AND owner_id = u FOR UPDATE;
  IF NOT FOUND OR lease.expires_at <= ts_now THEN
    RAISE EXCEPTION 'UNAUTHORIZED_RUNNER' USING ERRCODE = 'PT401';
  END IF;

  v_token_hash := encode(sha256(convert_to(p_runner_token, 'UTF8')), 'hex');
  IF v_token_hash IS DISTINCT FROM lease.token_hash THEN
    RAISE EXCEPTION 'UNAUTHORIZED_RUNNER' USING ERRCODE = 'PT401';
  END IF;

  FOR item IN SELECT * FROM jsonb_array_elements(p_results) LOOP
    IF jsonb_typeof(item) = 'object' AND COALESCE(item->>'caseKey', '') <> '' THEN
      by_key := by_key || jsonb_build_object(item->>'caseKey', item);
    END IF;
  END LOOP;

  FOR c IN
    SELECT * FROM public.qa_test_run_cases
    WHERE run_id = r.run_id AND owner_id = u
    ORDER BY case_index ASC
    FOR UPDATE
  LOOP
    item := by_key->(c.case_key);
    IF c.skip_requested THEN
      v_status := 'skipped';
      v_scenario_id := NULL;
      v_scenario_title := '';
      v_expected := c.reference_expected;
      v_actual := 'Dilewati atas pilihan pemilik sebelum eksekusi sesi.';
      v_evidence := '';
      v_block_reason := '';
      v_duration := 0;
      v_started := ts_now;
      v_finished := ts_now;
    ELSIF item IS NULL THEN
      v_status := 'blocked';
      v_scenario_id := c.scenario_id;
      v_scenario_title := c.scenario_title;
      v_expected := c.reference_expected;
      v_actual := 'Tidak ada hasil dari runner staging untuk case ini.';
      v_evidence := '';
      v_block_reason := COALESCE(NULLIF(trim(c.translation_reason), ''), 'Hasil runner tidak tersedia untuk case ini.');
      v_duration := 0;
      v_started := ts_now;
      v_finished := ts_now;
    ELSE
      v_scenario_id := NULLIF(COALESCE(item->>'scenarioId', ''), '');
      IF v_scenario_id IS NOT NULL AND v_scenario_id IN (
        'staging_entry_page_load',
        'staging_page_navigation_title',
        'staging_page_visible_text'
      ) THEN
        v_scenario_title := public.qa_approved_fixture_scenario_title(v_scenario_id);
      ELSE
        v_scenario_id := NULL;
        v_scenario_title := '';
      END IF;

      v_status := COALESCE(item->>'status', 'blocked');
      IF v_status NOT IN ('passed', 'failed', 'blocked', 'skipped') THEN
        v_status := 'blocked';
      END IF;
      IF v_status IN ('passed', 'failed') AND v_scenario_id IS NULL THEN
        v_status := 'blocked';
      END IF;

      v_expected := left(COALESCE(item->>'expected', c.reference_expected), 1000);
      v_actual := left(COALESCE(item->>'actual', ''), 2000);
      v_evidence := left(trim(COALESCE(item->>'evidenceSummary', '')), 1000);
      v_block_reason := CASE
        WHEN v_status = 'blocked' THEN left(COALESCE(NULLIF(trim(item->>'blockReason'), ''), NULLIF(trim(c.translation_reason), ''), 'Case diblokir pada environment staging.'), 500)
        ELSE ''
      END;
      v_duration := GREATEST(0, COALESCE((item->>'durationMs')::integer, 0));
      v_started := COALESCE((item->>'startedAt')::timestamptz, ts_now);
      v_finished := COALESCE((item->>'finishedAt')::timestamptz, ts_now);
    END IF;

    UPDATE public.qa_test_run_cases
      SET
        scenario_id = v_scenario_id,
        scenario_title = v_scenario_title,
        status = v_status,
        expected_text = v_expected,
        actual_text = v_actual,
        evidence_summary = v_evidence,
        block_reason = v_block_reason,
        duration_ms = v_duration,
        started_at = v_started,
        finished_at = v_finished
      WHERE run_case_id = c.run_case_id;

    IF v_status = 'failed' AND v_scenario_id IS NOT NULL AND length(v_evidence) > 0 THEN
      PERFORM public.qa_link_failure_bug_draft(
        u, r.run_id, c.run_case_id, r.environment,
        c.case_key, v_scenario_id, c.case_title,
        v_expected, v_actual, v_evidence, r.test_environment_id
      );
    END IF;
  END LOOP;

  DELETE FROM public.qa_staging_run_leases WHERE run_id = r.run_id;

  SELECT
    COUNT(*) FILTER (WHERE status = 'passed'),
    COUNT(*) FILTER (WHERE status = 'failed'),
    COUNT(*) FILTER (WHERE status = 'blocked'),
    COUNT(*) FILTER (WHERE status = 'skipped')
  INTO c_passed, c_failed, c_blocked, c_skipped
  FROM public.qa_test_run_cases
  WHERE run_id = r.run_id;

  UPDATE public.qa_test_runs
    SET
      status = 'completed',
      lease_expires_at = NULL,
      passed_cases = c_passed,
      failed_cases = c_failed,
      blocked_cases = c_blocked,
      skipped_cases = c_skipped,
      finished_at = clock_timestamp(),
      updated_at = clock_timestamp()
    WHERE run_id = r.run_id RETURNING * INTO r;

  SELECT COALESCE(jsonb_agg(
    to_jsonb(rc) || jsonb_build_object('bug_draft_id', l.bug_draft_id)
    ORDER BY rc.case_index ASC
  ), '[]'::jsonb)
    INTO case_rows
    FROM public.qa_test_run_cases rc
    LEFT JOIN public.qa_bug_report_draft_links l ON l.run_case_id = rc.run_case_id
    WHERE rc.run_id = r.run_id;
  SELECT COALESCE(jsonb_agg(DISTINCT to_jsonb(d)), '[]'::jsonb)
    INTO bug_rows
    FROM public.qa_bug_report_drafts d
    JOIN public.qa_bug_report_draft_links l ON l.bug_draft_id = d.bug_draft_id
    WHERE l.run_id = r.run_id AND d.owner_id = u;

  RETURN jsonb_build_object('run', to_jsonb(r), 'cases', case_rows, 'bugDrafts', bug_rows, 'replay', false);
END; $$;

REVOKE ALL ON FUNCTION public.qa_approved_fixture_scenario_title(text),
  public.qa_link_failure_bug_draft(uuid, uuid, uuid, text, text, text, text, text, text, text, uuid),
  public.qa_create_test_environment(text, text, text, boolean, uuid, text),
  public.qa_select_test_environment(text),
  public.qa_record_environment_check(uuid, text, text, text),
  public.qa_create_uploaded_test_run(text, integer, text, text, uuid, text, text, jsonb, uuid),
  public.qa_create_test_run(uuid, uuid, uuid, uuid, text, text, jsonb, uuid),
  public.qa_execute_testing_run(uuid),
  public.qa_claim_staging_testing_run(uuid, text, text),
  public.qa_complete_staging_testing_run(uuid, text, jsonb)
  FROM PUBLIC, anon, authenticated;

GRANT EXECUTE ON FUNCTION public.qa_create_test_environment(text, text, text, boolean, uuid, text),
  public.qa_select_test_environment(text),
  public.qa_record_environment_check(uuid, text, text, text),
  public.qa_create_uploaded_test_run(text, integer, text, text, uuid, text, text, jsonb, uuid),
  public.qa_create_test_run(uuid, uuid, uuid, uuid, text, text, jsonb, uuid),
  public.qa_execute_testing_run(uuid),
  public.qa_claim_staging_testing_run(uuid, text, text),
  public.qa_complete_staging_testing_run(uuid, text, jsonb)
  TO authenticated;

COMMIT;
