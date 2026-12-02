BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30s';

ALTER TABLE public.qa_test_runs
  DROP CONSTRAINT qa_test_runs_source_kind_check,
  DROP CONSTRAINT qa_test_runs_source_consistency,
  ADD CONSTRAINT qa_test_runs_source_kind_check CHECK (source_kind IN ('job_version', 'uploaded_csv', 'uploaded_xlsx')),
  ADD CONSTRAINT qa_test_runs_source_consistency CHECK (
    (source_kind = 'job_version' AND job_id IS NOT NULL AND execution_id IS NOT NULL AND deliverable_id IS NOT NULL AND version_id IS NOT NULL AND csv_source_id IS NULL)
    OR
    (source_kind IN ('uploaded_csv', 'uploaded_xlsx') AND job_id IS NULL AND execution_id IS NULL AND deliverable_id IS NULL AND version_id IS NULL
      AND ((source_kind = 'uploaded_csv') = (csv_source_id IS NOT NULL)))
  );

INSERT INTO storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
VALUES ('qa-testing-workbooks', 'qa-testing-workbooks', false, 3145728,
  ARRAY['application/vnd.openxmlformats-officedocument.spreadsheetml.sheet']);

-- Fences also constrain any permissive Storage policies added for other buckets.
CREATE FUNCTION public.qa_owns_testing_workbook_path(p_name text)
RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path = '' AS $$
  SELECT split_part(p_name, '/', 1) = (SELECT auth.uid())::text
    AND p_name ~ '^[0-9a-f-]{36}/(sources/[0-9a-f]{64}|results/[0-9a-f-]{36})[.]xlsx$'
    AND EXISTS (SELECT 1 FROM public.qa_members WHERE user_id = (SELECT auth.uid()) AND active)
    AND (split_part(p_name, '/', 2) = 'sources' OR EXISTS (
      SELECT 1 FROM public.qa_test_runs r
      WHERE r.owner_id = (SELECT auth.uid()) AND r.source_kind = 'uploaded_xlsx' AND r.status = 'completed'
        AND r.run_id::text || '.xlsx' = split_part(p_name, '/', 3)
    ));
$$;
REVOKE ALL ON FUNCTION public.qa_owns_testing_workbook_path(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.qa_owns_testing_workbook_path(text) TO anon, authenticated;

CREATE POLICY qa_testing_workbooks_select ON storage.objects FOR SELECT TO authenticated
  USING (bucket_id = 'qa-testing-workbooks' AND public.qa_owns_testing_workbook_path(name));
CREATE POLICY qa_testing_workbooks_insert ON storage.objects FOR INSERT TO authenticated
  WITH CHECK (bucket_id = 'qa-testing-workbooks' AND public.qa_owns_testing_workbook_path(name));
CREATE POLICY qa_testing_workbooks_select_fence ON storage.objects AS RESTRICTIVE FOR SELECT TO anon, authenticated
  USING (bucket_id <> 'qa-testing-workbooks' OR public.qa_owns_testing_workbook_path(name));
CREATE POLICY qa_testing_workbooks_insert_fence ON storage.objects AS RESTRICTIVE FOR INSERT TO anon, authenticated
  WITH CHECK (bucket_id <> 'qa-testing-workbooks' OR public.qa_owns_testing_workbook_path(name));
CREATE POLICY qa_testing_workbooks_update_fence ON storage.objects AS RESTRICTIVE FOR UPDATE TO anon, authenticated
  USING (bucket_id <> 'qa-testing-workbooks') WITH CHECK (bucket_id <> 'qa-testing-workbooks');
CREATE POLICY qa_testing_workbooks_delete_fence ON storage.objects AS RESTRICTIVE FOR DELETE TO anon, authenticated
  USING (bucket_id <> 'qa-testing-workbooks');

CREATE OR REPLACE FUNCTION public.qa_create_uploaded_xlsx_test_run(
  p_file_name text,
  p_size_bytes integer,
  p_sha256 text,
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
    OR p_file_name IS NULL OR p_file_name !~ '^[A-Za-z0-9][A-Za-z0-9_. -]{0,119}$' OR lower(p_file_name) NOT LIKE '%.xlsx'
    OR p_size_bytes IS NULL OR p_size_bytes NOT BETWEEN 1 AND 3145728
    OR p_sha256 IS NULL OR p_sha256 !~ '^[0-9a-f]{64}$'
    OR p_fingerprint IS NULL OR p_fingerprint !~ '^[0-9a-f]{64}$'
    OR p_note IS NULL OR length(p_note) > 500
    OR p_cases IS NULL OR jsonb_typeof(p_cases) <> 'array' THEN
    RAISE EXCEPTION 'INVALID_REQUEST' USING ERRCODE = 'PT400';
  END IF;

  case_count := jsonb_array_length(p_cases);
  IF case_count < 1 OR case_count > 200 THEN
    RAISE EXCEPTION 'INVALID_REQUEST' USING ERRCODE = 'PT400';
  END IF;

  -- Serialize workbook retries for the same owner/key before checking for a run.
  PERFORM pg_advisory_xact_lock(hashtextextended(u::text || ':' || p_idempotency_key::text, 0));
  SELECT * INTO existing_run FROM public.qa_test_runs
    WHERE owner_id = u AND idempotency_key = p_idempotency_key FOR UPDATE;
  IF FOUND THEN
    IF existing_run.source_kind <> 'uploaded_xlsx'
      OR existing_run.file_sha256 IS DISTINCT FROM p_sha256 OR existing_run.file_name IS DISTINCT FROM p_file_name
      OR existing_run.request_fingerprint IS DISTINCT FROM p_fingerprint THEN
      RAISE EXCEPTION 'IDEMPOTENCY_CONFLICT' USING ERRCODE = 'PT409';
    END IF;
    SELECT COALESCE(jsonb_agg(to_jsonb(c) ORDER BY c.case_index ASC), '[]'::jsonb)
      INTO existing_cases FROM public.qa_test_run_cases c WHERE c.run_id = existing_run.run_id;
    RETURN jsonb_build_object('run', to_jsonb(existing_run), 'cases', existing_cases, 'replay', true);
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM storage.objects
    WHERE bucket_id = 'qa-testing-workbooks'
      AND name = u::text || '/sources/' || p_sha256 || '.xlsx'
      AND metadata->>'size' = p_size_bytes::text
  ) THEN
    RAISE EXCEPTION 'ARTIFACT_NOT_FOUND' USING ERRCODE = 'PT404';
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

  INSERT INTO public.qa_test_runs (
    owner_id, source_kind,
    version_number, file_name, file_sha256,
    mode, environment, test_environment_id, environment_name, environment_base_url,
    idempotency_key, request_fingerprint, note, total_cases
  ) VALUES (
    u, 'uploaded_xlsx',
    1, p_file_name, p_sha256,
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

REVOKE ALL ON FUNCTION public.qa_create_uploaded_xlsx_test_run(text, integer, text, uuid, text, text, jsonb, uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.qa_create_uploaded_xlsx_test_run(text, integer, text, uuid, text, text, jsonb, uuid) TO authenticated;

COMMIT;
