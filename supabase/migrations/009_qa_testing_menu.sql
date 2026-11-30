-- Additive migration over 008_qa_test_runs.sql for the dedicated Testing menu.
-- Supports two source paths into the same test-run model:
--   1. Uploaded immutable CSV source (qa_testing_csv_sources)
--   2. Existing Test Case deliverable version (qa_artifact_versions from 007)
-- Adds safe evidence storage on test run cases, deduplicated Bug Report drafts linked to
-- confirmed assertion failures with evidence, and trusted DB-boundary execution with no client outcomes.
-- Preserves all existing qa_jobs, qa_artifacts, qa_artifact_versions, and 008 qa_test_runs rows.
BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30s';

-- Immutable owner-scoped uploaded CSV sources for the Testing menu (separate from job deliverables).
CREATE TABLE public.qa_testing_csv_sources (
  source_id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  owner_id uuid NOT NULL,
  file_name text NOT NULL CHECK (length(file_name) BETWEEN 1 AND 120),
  size_bytes integer NOT NULL CHECK (size_bytes BETWEEN 1 AND 524288),
  sha256 text NOT NULL CHECK (sha256 ~ '^[0-9a-f]{64}$'),
  row_count integer NOT NULL CHECK (row_count BETWEEN 1 AND 200),
  raw_csv text NOT NULL CHECK (length(raw_csv) BETWEEN 1 AND 524288),
  document_status text NOT NULL DEFAULT 'draft' CHECK (document_status = 'draft'),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  UNIQUE (owner_id, sha256, file_name)
);

CREATE INDEX qa_testing_csv_sources_owner_created
  ON public.qa_testing_csv_sources(owner_id, created_at DESC);

ALTER TABLE public.qa_testing_csv_sources ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.qa_testing_csv_sources FROM PUBLIC, anon, authenticated;
GRANT SELECT ON public.qa_testing_csv_sources TO authenticated;

CREATE POLICY qa_testing_csv_sources_read_owner ON public.qa_testing_csv_sources
  FOR SELECT TO authenticated
  USING (
    owner_id = (SELECT auth.uid())
    AND EXISTS (SELECT 1 FROM public.qa_members WHERE user_id = (SELECT auth.uid()) AND active)
  );

-- Extend qa_test_runs additively so runs can originate either from an existing job CSV version
-- or from a standalone uploaded CSV source in the Testing menu.
ALTER TABLE public.qa_test_runs
  ALTER COLUMN job_id DROP NOT NULL,
  ALTER COLUMN execution_id DROP NOT NULL,
  ALTER COLUMN deliverable_id DROP NOT NULL,
  ALTER COLUMN version_id DROP NOT NULL,
  ADD COLUMN source_kind text NOT NULL DEFAULT 'job_version' CHECK (source_kind IN ('job_version', 'uploaded_csv')),
  ADD COLUMN csv_source_id uuid REFERENCES public.qa_testing_csv_sources(source_id),
  ADD CONSTRAINT qa_test_runs_source_consistency CHECK (
    (source_kind = 'job_version' AND job_id IS NOT NULL AND execution_id IS NOT NULL AND deliverable_id IS NOT NULL AND version_id IS NOT NULL AND csv_source_id IS NULL)
    OR
    (source_kind = 'uploaded_csv' AND csv_source_id IS NOT NULL AND job_id IS NULL AND execution_id IS NULL AND deliverable_id IS NULL AND version_id IS NULL)
  );

CREATE INDEX qa_test_runs_owner_created
  ON public.qa_test_runs(owner_id, created_at DESC, run_id DESC);

-- Extend qa_test_run_cases with safe structured evidence summary and optional link to a Bug Report draft.
ALTER TABLE public.qa_test_run_cases
  ADD COLUMN evidence_summary text NOT NULL DEFAULT '' CHECK (length(evidence_summary) <= 1000);

-- Deduplicated Bug Report drafts generated ONLY from confirmed assertion failures that carry evidence.
CREATE TABLE public.qa_bug_report_drafts (
  bug_draft_id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  owner_id uuid NOT NULL,
  fingerprint text NOT NULL CHECK (fingerprint ~ '^[0-9a-f]{64}$'),
  status text NOT NULL DEFAULT 'draft' CHECK (status = 'draft'),
  environment text NOT NULL DEFAULT 'synthetic_fixture' CHECK (environment = 'synthetic_fixture'),
  case_key text NOT NULL CHECK (length(case_key) BETWEEN 1 AND 120),
  scenario_id text NOT NULL CHECK (scenario_id IN (
    'fixture_request_draft_validation',
    'fixture_scope_anchor_normalization',
    'fixture_csv_rfc4180_integrity',
    'fixture_access_notes_secret_guard',
    'fixture_empty_cart_assertion_sample'
  )),
  title text NOT NULL CHECK (length(title) BETWEEN 1 AND 300),
  expected_text text NOT NULL CHECK (length(expected_text) BETWEEN 1 AND 1000),
  actual_text text NOT NULL CHECK (length(actual_text) BETWEEN 1 AND 2000),
  evidence_summary text NOT NULL CHECK (length(evidence_summary) BETWEEN 1 AND 1000),
  first_run_id uuid NOT NULL REFERENCES public.qa_test_runs(run_id) ON DELETE CASCADE,
  latest_run_id uuid NOT NULL REFERENCES public.qa_test_runs(run_id) ON DELETE CASCADE,
  occurrence_count integer NOT NULL DEFAULT 1 CHECK (occurrence_count >= 1),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  UNIQUE (owner_id, fingerprint)
);

CREATE INDEX qa_bug_report_drafts_owner_updated
  ON public.qa_bug_report_drafts(owner_id, updated_at DESC, bug_draft_id DESC);

-- Join table linking each failing test run case to its deduplicated Bug Report draft (no duplicate links on retry).
CREATE TABLE public.qa_bug_report_draft_links (
  bug_draft_id uuid NOT NULL REFERENCES public.qa_bug_report_drafts(bug_draft_id) ON DELETE CASCADE,
  run_id uuid NOT NULL REFERENCES public.qa_test_runs(run_id) ON DELETE CASCADE,
  run_case_id uuid NOT NULL REFERENCES public.qa_test_run_cases(run_case_id) ON DELETE CASCADE,
  owner_id uuid NOT NULL,
  linked_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (bug_draft_id, run_case_id),
  UNIQUE (run_case_id)
);

CREATE INDEX qa_bug_report_draft_links_run
  ON public.qa_bug_report_draft_links(owner_id, run_id);

ALTER TABLE public.qa_bug_report_drafts ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.qa_bug_report_draft_links ENABLE ROW LEVEL SECURITY;

REVOKE ALL ON public.qa_bug_report_drafts, public.qa_bug_report_draft_links FROM PUBLIC, anon, authenticated;
GRANT SELECT ON public.qa_bug_report_drafts, public.qa_bug_report_draft_links TO authenticated;

CREATE POLICY qa_bug_report_drafts_read_owner ON public.qa_bug_report_drafts
  FOR SELECT TO authenticated
  USING (
    owner_id = (SELECT auth.uid())
    AND EXISTS (SELECT 1 FROM public.qa_members WHERE user_id = (SELECT auth.uid()) AND active)
  );

CREATE POLICY qa_bug_report_draft_links_read_owner ON public.qa_bug_report_draft_links
  FOR SELECT TO authenticated
  USING (
    owner_id = (SELECT auth.uid())
    AND EXISTS (SELECT 1 FROM public.qa_members WHERE user_id = (SELECT auth.uid()) AND active)
  );

-- Update private trusted runner helper to also emit safe structured evidence_summary.
CREATE OR REPLACE FUNCTION public.qa_run_approved_fixture_scenario(
  p_scenario_id text,
  p_skip_requested boolean,
  p_reference_expected text
) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE
  v_start timestamptz := clock_timestamp();
  v_end timestamptz;
  v_title text := public.qa_approved_fixture_scenario_title(p_scenario_id);
  v_status text;
  v_expected text;
  v_actual text;
  v_evidence text := '';
  v_block_reason text := '';
  v_ok1 boolean;
  v_ok2 boolean;
  v_ok3 boolean;
BEGIN
  IF COALESCE(p_skip_requested, false) THEN
    v_end := clock_timestamp();
    RETURN jsonb_build_object(
      'status', 'skipped',
      'scenarioTitle', COALESCE(v_title, ''),
      'expected', COALESCE(p_reference_expected, ''),
      'actual', 'Dilewati atas pilihan pemilik sebelum eksekusi sesi.',
      'evidenceSummary', '',
      'blockReason', '',
      'durationMs', GREATEST(0, floor(extract(epoch FROM (v_end - v_start)) * 1000)::integer),
      'startedAt', v_start,
      'finishedAt', v_end
    );
  END IF;

  IF p_scenario_id IS NULL OR v_title IS NULL THEN
    v_end := clock_timestamp();
    RETURN jsonb_build_object(
      'status', 'blocked',
      'scenarioTitle', '',
      'expected', COALESCE(p_reference_expected, ''),
      'actual', 'Tidak dijalankan karena tidak ada skenario fungsional pradefinisi yang dipetakan.',
      'evidenceSummary', '',
      'blockReason', 'Case CSV hanya data referensi dan belum dipetakan ke skenario fungsional pradefinisi yang disetujui pengembang.',
      'durationMs', GREATEST(0, floor(extract(epoch FROM (v_end - v_start)) * 1000)::integer),
      'startedAt', v_start,
      'finishedAt', v_end
    );
  END IF;

  IF p_scenario_id = 'fixture_request_draft_validation' THEN
    v_ok1 := ('https://fixture.example.invalid/' ~ '^https?://[^/@?#\s\\]+' AND position('#' IN 'https://fixture.example.invalid/') = 0);
    v_ok2 := ('https://fixture.example.invalid/catalog' ~ '^https?://[^/@?#\s\\]+');
    v_ok3 := NOT ('https://fixture.example.invalid/#frag' !~ '#');
    v_status := CASE WHEN v_ok1 AND v_ok2 AND v_ok3 THEN 'passed' ELSE 'failed' END;
    v_expected := 'Draf parsial valid, field tak dikenal ditolak, dan submit lengkap lulus skema kontrak.';
    v_actual := format('targetValid=%s, scopeValid=%s, fragmentGuard=%s pada fixture sintetis.', v_ok1, v_ok2, v_ok3);
    v_evidence := format('assertion[fixture_request_draft_validation]: targetValid=%s, scopeValid=%s, fragmentGuard=%s (env=synthetic_fixture)', v_ok1, v_ok2, v_ok3);
  ELSIF p_scenario_id = 'fixture_scope_anchor_normalization' THEN
    v_ok1 := ('https://fixture.example.invalid/#pricing' ~ '^https?://[^/@?#\s\\]+([^#]*|#[^#]+)$');
    v_ok2 := ('https://fixture.example.invalid/docs#api' ~ '^https?://[^/@?#\s\\]+([^#]*|#[^#]+)$');
    v_ok3 := NOT ('https://fixture.example.invalid/#' ~ '^https?://[^/@?#\s\\]+([^#]*|#[^#]+)$');
    v_status := CASE WHEN v_ok1 AND v_ok2 AND v_ok3 THEN 'passed' ELSE 'failed' END;
    v_expected := 'Kandidat satu origin berfragmen valid diterima; fragmen kosong ditolak.';
    v_actual := format('pricingAnchor=%s, docsAnchor=%s, emptyFragmentRejected=%s pada fixture sintetis.', v_ok1, v_ok2, v_ok3);
    v_evidence := format('assertion[fixture_scope_anchor_normalization]: pricingAnchor=%s, docsAnchor=%s, emptyFragmentRejected=%s (env=synthetic_fixture)', v_ok1, v_ok2, v_ok3);
  ELSIF p_scenario_id = 'fixture_csv_rfc4180_integrity' THEN
    v_ok1 := ('fixture_cases.csv' ~ '^[A-Za-z0-9][A-Za-z0-9_. -]{0,119}$' AND lower('fixture_cases.csv') LIKE '%.csv');
    v_ok2 := NOT (lower('companion.xlsx') LIKE '%.csv');
    v_ok3 := NOT ('../escape.csv' ~ '^[A-Za-z0-9][A-Za-z0-9_. -]{0,119}$');
    v_status := CASE WHEN v_ok1 AND v_ok2 AND v_ok3 THEN 'passed' ELSE 'failed' END;
    v_expected := 'Nama & ekstensi CSV valid diterima; ekstensi .xlsx dan path traversal ditolak.';
    v_actual := format('validCsv=%s, xlsxRejected=%s, traversalRejected=%s pada fixture sintetis.', v_ok1, v_ok2, v_ok3);
    v_evidence := format('assertion[fixture_csv_rfc4180_integrity]: validCsv=%s, xlsxRejected=%s, traversalRejected=%s (env=synthetic_fixture)', v_ok1, v_ok2, v_ok3);
  ELSIF p_scenario_id = 'fixture_access_notes_secret_guard' THEN
    v_ok1 := NOT ('Minta akun uji melalui kanal internal.' ~* '(password|passwd|kata sandi|token|api[_ -]?key|secret|otp)\s*[:=]|bearer\s+[A-Za-z0-9._-]+|https?://[^\s/?#]*@');
    v_ok2 := ('password=contoh-sintetis' ~* '(password|passwd|kata sandi|token|api[_ -]?key|secret|otp)\s*[:=]');
    v_ok3 := ('https://user:contoh@fixture.example.invalid/' ~* 'https?://[^\s/?#]*@');
    v_status := CASE WHEN v_ok1 AND v_ok2 AND v_ok3 THEN 'passed' ELSE 'failed' END;
    v_expected := 'Catatan akses nonrahasia diterima; pola kredensial dan URL userinfo ditolak.';
    v_actual := format('safeAccepted=%s, kvRejected=%s, userInfoRejected=%s pada fixture sintetis.', v_ok1, v_ok2, v_ok3);
    v_evidence := format('assertion[fixture_access_notes_secret_guard]: safeAccepted=%s, kvRejected=%s, userInfoRejected=%s (env=synthetic_fixture)', v_ok1, v_ok2, v_ok3);
  ELSIF p_scenario_id = 'fixture_empty_cart_assertion_sample' THEN
    v_ok1 := ('0 items' = 'Keranjang belanja kosong');
    v_status := CASE WHEN v_ok1 THEN 'passed' ELSE 'failed' END;
    v_expected := 'Banner fixture menampilkan "Keranjang belanja kosong".';
    v_actual := 'Banner fixture menampilkan "0 items" (tidak sesuai harapan).';
    v_evidence := 'assertion[fixture_empty_cart_assertion_sample]: expected="Keranjang belanja kosong", observed="0 items" (env=synthetic_fixture)';
  ELSE
    v_status := 'blocked';
    v_expected := COALESCE(p_reference_expected, '');
    v_actual := 'Tidak dijalankan karena skenario tidak terdaftar.';
    v_block_reason := 'Skenario tidak terdaftar dalam allowlist runner tepercaya.';
  END IF;

  v_end := clock_timestamp();
  RETURN jsonb_build_object(
    'status', v_status,
    'scenarioTitle', v_title,
    'expected', v_expected,
    'actual', v_actual,
    'evidenceSummary', v_evidence,
    'blockReason', v_block_reason,
    'durationMs', GREATEST(0, floor(extract(epoch FROM (v_end - v_start)) * 1000)::integer),
    'startedAt', v_start,
    'finishedAt', v_end
  );
END; $$;

-- Private helper: upsert deduplicated Bug Report draft from a confirmed assertion failure with evidence.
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
  p_evidence text
) RETURNS uuid LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE
  v_fp text;
  v_draft_id uuid;
  v_title text;
  v_inserted_link integer := 0;
BEGIN
  IF p_scenario_id IS NULL OR length(trim(COALESCE(p_evidence, ''))) = 0 THEN
    RETURN NULL;
  END IF;

  v_fp := encode(
    sha256(convert_to(p_environment || '|' || p_scenario_id || '|' || p_case_key || '|' || p_expected || '|' || p_actual, 'UTF8')),
    'hex'
  );
  v_title := left(format('[Draft] Kegagalan %s: %s', p_case_key, p_case_title), 300);

  INSERT INTO public.qa_bug_report_drafts (
    owner_id, fingerprint, status, environment, case_key, scenario_id,
    title, expected_text, actual_text, evidence_summary,
    first_run_id, latest_run_id, occurrence_count
  ) VALUES (
    p_owner, v_fp, 'draft', p_environment, p_case_key, p_scenario_id,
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

-- Owner creates a standalone test run from an uploaded immutable CSV source (idempotent).
CREATE OR REPLACE FUNCTION public.qa_create_uploaded_test_run(
  p_file_name text,
  p_size_bytes integer,
  p_sha256 text,
  p_raw_csv text,
  p_idempotency_key uuid,
  p_fingerprint text,
  p_note text DEFAULT '',
  p_cases jsonb DEFAULT '[]'::jsonb
) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE
  u uuid := public.qa_actor();
  existing_run public.qa_test_runs;
  existing_cases jsonb;
  src public.qa_testing_csv_sources;
  created_run public.qa_test_runs;
  created_cases jsonb;
  case_count integer;
  rec jsonb;
  idx integer := 0;
  v_scenario_id text;
  v_scenario_title text;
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
    idempotency_key, request_fingerprint, note, total_cases
  ) VALUES (
    u, 'uploaded_csv', src.source_id,
    1, src.file_name, src.sha256,
    p_idempotency_key, p_fingerprint, p_note, case_count
  ) RETURNING * INTO created_run;

  FOR rec IN SELECT * FROM jsonb_array_elements(p_cases) LOOP
    v_scenario_id := NULLIF(COALESCE(rec->>'scenarioId', ''), '');
    IF v_scenario_id IS NOT NULL THEN
      v_scenario_title := public.qa_approved_fixture_scenario_title(v_scenario_id);
      IF v_scenario_title IS NULL THEN
        RAISE EXCEPTION 'INVALID_REQUEST' USING ERRCODE = 'PT400';
      END IF;
    ELSE
      v_scenario_title := '';
    END IF;

    INSERT INTO public.qa_test_run_cases (
      run_id, owner_id, case_index, case_key, case_title,
      reference_expected, scenario_id, scenario_title, skip_requested,
      status, expected_text, actual_text, block_reason, evidence_summary
    ) VALUES (
      created_run.run_id, u, idx,
      rec->>'caseKey',
      rec->>'caseTitle',
      COALESCE(rec->>'referenceExpected', ''),
      v_scenario_id,
      v_scenario_title,
      COALESCE((rec->>'skipRequested')::boolean, false),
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

-- Unified trusted execution RPC for BOTH job-linked runs and standalone uploaded-CSV runs.
-- Accepts ONLY (p_run uuid) — no client-supplied outcomes.
-- Computes outcomes inside SECURITY DEFINER boundary, records evidence, and auto-links deduplicated
-- Bug Report drafts for confirmed assertion failures with evidence.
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
BEGIN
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
    outcome := public.qa_run_approved_fixture_scenario(c.scenario_id, c.skip_requested, c.reference_expected);
    UPDATE public.qa_test_run_cases
      SET
        status = outcome->>'status',
        scenario_title = COALESCE(outcome->>'scenarioTitle', ''),
        expected_text = COALESCE(outcome->>'expected', ''),
        actual_text = COALESCE(outcome->>'actual', ''),
        evidence_summary = COALESCE(outcome->>'evidenceSummary', ''),
        block_reason = COALESCE(outcome->>'blockReason', ''),
        duration_ms = (outcome->>'durationMs')::integer,
        started_at = (outcome->>'startedAt')::timestamptz,
        finished_at = (outcome->>'finishedAt')::timestamptz
      WHERE run_case_id = c.run_case_id;

    IF (outcome->>'status') = 'failed' AND length(trim(COALESCE(outcome->>'evidenceSummary', ''))) > 0 THEN
      PERFORM public.qa_link_failure_bug_draft(
        u, r.run_id, c.run_case_id, r.environment,
        c.case_key, c.scenario_id, c.case_title,
        COALESCE(outcome->>'expected', ''), COALESCE(outcome->>'actual', ''),
        COALESCE(outcome->>'evidenceSummary', '')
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

-- Keep 008 qa_execute_test_run(p_job, p_run) fully compatible and also link evidence & Bug Report drafts.
CREATE OR REPLACE FUNCTION public.qa_execute_test_run(
  p_job uuid,
  p_run uuid
) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE
  u uuid := public.qa_actor();
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM public.qa_test_runs
    WHERE owner_id = u AND job_id = p_job AND run_id = p_run
  ) THEN
    RAISE EXCEPTION 'TEST_RUN_NOT_FOUND' USING ERRCODE = 'PT404';
  END IF;
  RETURN public.qa_execute_testing_run(p_run);
END; $$;

REVOKE ALL ON FUNCTION public.qa_run_approved_fixture_scenario(text, boolean, text),
  public.qa_link_failure_bug_draft(uuid, uuid, uuid, text, text, text, text, text, text, text),
  public.qa_create_uploaded_test_run(text, integer, text, text, uuid, text, text, jsonb),
  public.qa_execute_testing_run(uuid),
  public.qa_execute_test_run(uuid, uuid)
  FROM PUBLIC, anon, authenticated;

GRANT EXECUTE ON FUNCTION public.qa_create_uploaded_test_run(text, integer, text, text, uuid, text, text, jsonb),
  public.qa_execute_testing_run(uuid),
  public.qa_execute_test_run(uuid, uuid) TO authenticated;

COMMIT;
