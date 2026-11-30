-- Additive migration over 009_qa_testing_menu.sql for bounded CSV-to-structured-fixture-actions execution.
-- Replaces strict synthetic ID-only dependency for the Testing menu with a deterministic, validated
-- action plan executed strictly inside SECURITY DEFINER against fixed in-process project fixtures.
-- Preserves all existing 008/009 rows, RLS policies, owner-only access, idempotency, and legacy scenarios.
BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30s';

-- Add structured action plan & translator block reason to qa_test_run_cases (nullable / default empty for 008/009 rows).
ALTER TABLE public.qa_test_run_cases
  ADD COLUMN IF NOT EXISTS action_plan jsonb CHECK (action_plan IS NULL OR length(action_plan::text) <= 8192),
  ADD COLUMN IF NOT EXISTS translation_reason text NOT NULL DEFAULT '' CHECK (length(translation_reason) <= 500);

-- Allow 'fixture_structured_steps' in deduplicated Bug Report drafts alongside the 5 legacy fixture scenarios.
ALTER TABLE public.qa_bug_report_drafts
  DROP CONSTRAINT IF EXISTS qa_bug_report_drafts_scenario_id_check;

ALTER TABLE public.qa_bug_report_drafts
  ADD CONSTRAINT qa_bug_report_drafts_scenario_id_check CHECK (scenario_id IN (
    'fixture_request_draft_validation',
    'fixture_scope_anchor_normalization',
    'fixture_csv_rfc4180_integrity',
    'fixture_access_notes_secret_guard',
    'fixture_empty_cart_assertion_sample',
    'fixture_structured_steps'
  ));

-- Extend approved scenario title lookup to recognize 'fixture_structured_steps'.
CREATE OR REPLACE FUNCTION public.qa_approved_fixture_scenario_title(p_scenario_id text)
RETURNS text LANGUAGE sql IMMUTABLE SET search_path = '' AS $$
  SELECT CASE p_scenario_id
    WHEN 'fixture_request_draft_validation' THEN 'Validasi draf & submit permintaan QA (fixture sintetis)'
    WHEN 'fixture_scope_anchor_normalization' THEN 'Normalisasi & deduplikasi URL anchor cakupan (fixture HTML sintetis)'
    WHEN 'fixture_csv_rfc4180_integrity' THEN 'Validasi integritas CSV RFC 4180 & penolakan non-CSV (fixture sintetis)'
    WHEN 'fixture_access_notes_secret_guard' THEN 'Guard penolakan pola kredensial pada catatan akses (fixture sintetis)'
    WHEN 'fixture_empty_cart_assertion_sample' THEN 'Simulasi kegagalan assertion banner keranjang kosong (fixture sintetis)'
    WHEN 'fixture_structured_steps' THEN 'Eksekusi langkah fungsional terstruktur (fixture proyek)'
    ELSE NULL
  END;
$$;

-- Private helper: evaluate validated structured functional actions strictly against fixed in-process fixture pages.
-- No external HTTP, no browser, no dynamic code execution, no arbitrary URLs/selectors, no real target access.
CREATE OR REPLACE FUNCTION public.qa_execute_structured_fixture_plan(
  p_plan jsonb,
  p_skip_requested boolean,
  p_reference_expected text,
  p_translation_reason text DEFAULT ''
) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE
  v_start timestamptz := clock_timestamp();
  v_end timestamptz;
  v_page_id text;
  v_path text;
  v_title text;
  v_heading text;
  v_texts text[];
  v_controls text[];
  v_dynamic_texts text[] := ARRAY[]::text[];
  v_trace text[] := ARRAY[]::text[];
  v_step jsonb;
  v_action text;
  v_control text;
  v_expected_needle text;
  v_visible_list text[];
  v_matched boolean;
  v_expected text;
  v_actual text;
  v_evidence text;
  v_pages constant jsonb := '{
    "home": {
      "path": "/",
      "title": "Beranda Fixture Proyek",
      "heading": "Solusi Digital Terpadu",
      "texts": ["Mulai Sekarang","Pelajari Lebih Lanjut","Unduh","Harga","Dokumentasi","Navigasi Utama","Footer Hak Cipta"],
      "controls": ["cta_start","nav_pricing","nav_docs","nav_download","nav_cart","nav_contact"]
    },
    "pricing": {
      "path": "/pricing",
      "title": "Harga & Paket Fixture",
      "heading": "Pilih Paket Sesuai Kebutuhan",
      "texts": ["Gratis","Pro","Enterprise","Bandingkan Paket","Mulai Uji Coba"],
      "controls": ["btn_select_free","btn_select_pro","nav_docs","nav_download","nav_contact"]
    },
    "docs": {
      "path": "/docs",
      "title": "Dokumentasi Fixture",
      "heading": "Panduan Memulai",
      "texts": ["API Reference","Panduan Cepat","Contoh Integrasi","Cari Dokumentasi"],
      "controls": ["nav_pricing","nav_download","nav_contact"]
    },
    "download": {
      "path": "/download",
      "title": "Unduh Aplikasi Fixture",
      "heading": "Unduh Versi Terbaru",
      "texts": ["Unduh untuk Windows","Unduh untuk macOS","Unduh untuk Linux","Catatan Rilis"],
      "controls": ["btn_download_installer","nav_docs","nav_pricing"]
    },
    "cart": {
      "path": "/cart",
      "title": "Keranjang Fixture",
      "heading": "Ringkasan Keranjang",
      "texts": ["0 items","Lanjutkan Belanja"],
      "controls": ["nav_pricing","nav_contact"]
    },
    "contact": {
      "path": "/contact",
      "title": "Kontak & Dukungan Fixture",
      "heading": "Hubungi Tim Dukungan",
      "texts": ["Kirim Pesan","Email","Subjek","Pesan berhasil dikirim"],
      "controls": ["form_contact_submit","nav_docs"]
    }
  }'::jsonb;
  v_page_obj jsonb;
BEGIN
  IF COALESCE(p_skip_requested, false) THEN
    v_end := clock_timestamp();
    RETURN jsonb_build_object(
      'status', 'skipped',
      'scenarioTitle', 'Eksekusi langkah fungsional terstruktur (fixture proyek)',
      'expected', COALESCE(p_reference_expected, ''),
      'actual', 'Dilewati atas pilihan pemilik sebelum eksekusi sesi.',
      'evidenceSummary', '',
      'blockReason', '',
      'durationMs', GREATEST(0, floor(extract(epoch FROM (v_end - v_start)) * 1000)::integer),
      'startedAt', v_start,
      'finishedAt', v_end
    );
  END IF;

  IF p_plan IS NULL OR jsonb_typeof(p_plan) <> 'object'
    OR jsonb_typeof(p_plan->'steps') <> 'array'
    OR jsonb_array_length(p_plan->'steps') < 2
    OR jsonb_array_length(p_plan->'steps') > 8 THEN
    v_end := clock_timestamp();
    RETURN jsonb_build_object(
      'status', 'blocked',
      'scenarioTitle', 'Eksekusi langkah fungsional terstruktur (fixture proyek)',
      'expected', COALESCE(p_reference_expected, ''),
      'actual', 'Tidak dijalankan karena tidak ada rencana tindakan fixture tervalidasi.',
      'evidenceSummary', '',
      'blockReason', COALESCE(NULLIF(trim(p_translation_reason), ''), 'Langkah CSV ambigu atau belum didukung oleh katalog tindakan fixture terbatas.'),
      'durationMs', GREATEST(0, floor(extract(epoch FROM (v_end - v_start)) * 1000)::integer),
      'startedAt', v_start,
      'finishedAt', v_end
    );
  END IF;

  v_page_id := p_plan->>'pageId';
  v_page_obj := v_pages->v_page_id;
  IF v_page_obj IS NULL THEN
    v_end := clock_timestamp();
    RETURN jsonb_build_object(
      'status', 'blocked',
      'scenarioTitle', 'Eksekusi langkah fungsional terstruktur (fixture proyek)',
      'expected', COALESCE(p_reference_expected, ''),
      'actual', 'Halaman fixture tidak terdaftar.',
      'evidenceSummary', '',
      'blockReason', 'Halaman target tidak termasuk dalam katalog halaman fixture in-process.',
      'durationMs', GREATEST(0, floor(extract(epoch FROM (v_end - v_start)) * 1000)::integer),
      'startedAt', v_start,
      'finishedAt', v_end
    );
  END IF;

  v_path := v_page_obj->>'path';
  v_title := v_page_obj->>'title';
  v_heading := v_page_obj->>'heading';
  SELECT ARRAY(SELECT jsonb_array_elements_text(v_page_obj->'texts')) INTO v_texts;
  SELECT ARRAY(SELECT jsonb_array_elements_text(v_page_obj->'controls')) INTO v_controls;

  FOR v_step IN SELECT * FROM jsonb_array_elements(p_plan->'steps') LOOP
    v_action := v_step->>'action';

    IF v_action = 'navigate_fixture_page' THEN
      v_page_id := v_step->>'pageId';
      v_page_obj := v_pages->v_page_id;
      IF v_page_obj IS NULL THEN
        v_end := clock_timestamp();
        RETURN jsonb_build_object(
          'status', 'blocked',
          'scenarioTitle', 'Eksekusi langkah fungsional terstruktur (fixture proyek)',
          'expected', COALESCE(p_reference_expected, ''),
          'actual', 'Halaman tujuan navigasi tidak terdaftar di fixture.',
          'evidenceSummary', '',
          'blockReason', 'Tindakan navigate_fixture_page merujuk halaman di luar katalog fixture.',
          'durationMs', GREATEST(0, floor(extract(epoch FROM (v_end - v_start)) * 1000)::integer),
          'startedAt', v_start,
          'finishedAt', v_end
        );
      END IF;
      v_path := v_page_obj->>'path';
      v_title := v_page_obj->>'title';
      v_heading := v_page_obj->>'heading';
      SELECT ARRAY(SELECT jsonb_array_elements_text(v_page_obj->'texts')) INTO v_texts;
      SELECT ARRAY(SELECT jsonb_array_elements_text(v_page_obj->'controls')) INTO v_controls;
      v_trace := array_append(v_trace, format('navigate(%s)', v_path));

    ELSIF v_action = 'click_fixture_control' THEN
      v_control := v_step->>'controlId';
      IF v_control IS NULL OR NOT (v_control = ANY(v_controls)) THEN
        v_end := clock_timestamp();
        RETURN jsonb_build_object(
          'status', 'blocked',
          'scenarioTitle', 'Eksekusi langkah fungsional terstruktur (fixture proyek)',
          'expected', COALESCE(p_reference_expected, ''),
          'actual', format('Kontrol "%s" tidak tersedia di halaman fixture %s.', COALESCE(v_control, ''), v_path),
          'evidenceSummary', '',
          'blockReason', format('Kontrol fixture "%s" tidak ditemukan pada halaman %s.', COALESCE(v_control, ''), v_path),
          'durationMs', GREATEST(0, floor(extract(epoch FROM (v_end - v_start)) * 1000)::integer),
          'startedAt', v_start,
          'finishedAt', v_end
        );
      END IF;
      v_trace := array_append(v_trace, format('click(%s)', v_control));

      IF v_control = 'cta_start' THEN
        v_dynamic_texts := array_append(v_dynamic_texts, 'Panduan Memulai');
        v_page_id := 'docs';
      ELSIF v_control = 'nav_pricing' THEN v_page_id := 'pricing';
      ELSIF v_control = 'nav_docs' THEN v_page_id := 'docs';
      ELSIF v_control = 'nav_download' THEN v_page_id := 'download';
      ELSIF v_control = 'nav_cart' THEN v_page_id := 'cart';
      ELSIF v_control = 'nav_contact' THEN v_page_id := 'contact';
      ELSIF v_control = 'btn_select_free' THEN v_dynamic_texts := array_append(v_dynamic_texts, 'Paket Gratis dipilih');
      ELSIF v_control = 'btn_select_pro' THEN v_dynamic_texts := array_append(v_dynamic_texts, 'Paket Pro dipilih');
      ELSIF v_control = 'btn_download_installer' THEN v_dynamic_texts := array_append(v_dynamic_texts, 'Unduhan installer dimulai');
      ELSIF v_control = 'form_contact_submit' THEN v_dynamic_texts := array_append(v_dynamic_texts, 'Pesan berhasil dikirim');
      END IF;

      IF v_control IN ('cta_start','nav_pricing','nav_docs','nav_download','nav_cart','nav_contact') THEN
        v_page_obj := v_pages->v_page_id;
        v_path := v_page_obj->>'path';
        v_title := v_page_obj->>'title';
        v_heading := v_page_obj->>'heading';
        SELECT ARRAY(SELECT jsonb_array_elements_text(v_page_obj->'texts')) INTO v_texts;
        SELECT ARRAY(SELECT jsonb_array_elements_text(v_page_obj->'controls')) INTO v_controls;
        v_trace := array_append(v_trace, format('redirect(%s)', v_path));
      END IF;

    ELSIF v_action = 'assert_page_title' THEN
      v_expected_needle := trim(COALESCE(v_step->>'expectedText', ''));
      v_matched := position(lower(v_expected_needle) IN lower(v_title || ' ' || v_heading)) > 0;
      v_expected := format('Judul/heading halaman fixture (%s) memuat "%s".', v_path, v_expected_needle);
      IF v_matched THEN
        v_actual := format('Judul "%s" dan heading "%s" pada %s sesuai.', v_title, v_heading, v_path);
      ELSE
        v_actual := format('Judul aktual "%s" (heading "%s") pada %s tidak memuat "%s".', v_title, v_heading, v_path, v_expected_needle);
      END IF;
      v_evidence := left(format('fixture[%s] steps=[%s] assert_page_title expected="%s" observed_title="%s" observed_heading="%s" matched=%s',
        v_path, array_to_string(v_trace, ' -> '), v_expected_needle, v_title, v_heading, v_matched), 1000);
      v_end := clock_timestamp();
      RETURN jsonb_build_object(
        'status', CASE WHEN v_matched THEN 'passed' ELSE 'failed' END,
        'scenarioTitle', 'Eksekusi langkah fungsional terstruktur (fixture proyek)',
        'expected', v_expected,
        'actual', v_actual,
        'evidenceSummary', v_evidence,
        'blockReason', '',
        'durationMs', GREATEST(0, floor(extract(epoch FROM (v_end - v_start)) * 1000)::integer),
        'startedAt', v_start,
        'finishedAt', v_end
      );

    ELSIF v_action = 'assert_text_visible' THEN
      v_expected_needle := trim(COALESCE(v_step->>'expectedText', ''));
      v_visible_list := ARRAY[v_title, v_heading] || v_texts || v_dynamic_texts;
      SELECT EXISTS (
        SELECT 1 FROM unnest(v_visible_list) AS item
        WHERE position(lower(v_expected_needle) IN lower(item)) > 0
      ) INTO v_matched;
      v_expected := format('Teks "%s" terlihat pada halaman fixture %s.', v_expected_needle, v_path);
      IF v_matched THEN
        v_actual := format('Teks "%s" ditemukan pada halaman fixture %s.', v_expected_needle, v_path);
      ELSE
        v_actual := format('Teks "%s" tidak ditemukan pada halaman fixture %s (konten terlihat: %s).',
          v_expected_needle, v_path, array_to_string(v_visible_list[1:5], ' | '));
      END IF;
      v_evidence := left(format('fixture[%s] steps=[%s] assert_text_visible expected="%s" observed=[%s] matched=%s',
        v_path, array_to_string(v_trace, ' -> '), v_expected_needle, array_to_string(v_visible_list[1:5], ' | '), v_matched), 1000);
      v_end := clock_timestamp();
      RETURN jsonb_build_object(
        'status', CASE WHEN v_matched THEN 'passed' ELSE 'failed' END,
        'scenarioTitle', 'Eksekusi langkah fungsional terstruktur (fixture proyek)',
        'expected', v_expected,
        'actual', v_actual,
        'evidenceSummary', v_evidence,
        'blockReason', '',
        'durationMs', GREATEST(0, floor(extract(epoch FROM (v_end - v_start)) * 1000)::integer),
        'startedAt', v_start,
        'finishedAt', v_end
      );

    ELSE
      v_end := clock_timestamp();
      RETURN jsonb_build_object(
        'status', 'blocked',
        'scenarioTitle', 'Eksekusi langkah fungsional terstruktur (fixture proyek)',
        'expected', COALESCE(p_reference_expected, ''),
        'actual', 'Tindakan tidak dikenal pada katalog fixture.',
        'evidenceSummary', '',
        'blockReason', format('Tindakan "%s" tidak termasuk dalam daftar tindakan fixture tervalidasi.', COALESCE(v_action, '')),
        'durationMs', GREATEST(0, floor(extract(epoch FROM (v_end - v_start)) * 1000)::integer),
        'startedAt', v_start,
        'finishedAt', v_end
      );
    END IF;
  END LOOP;

  v_end := clock_timestamp();
  RETURN jsonb_build_object(
    'status', 'blocked',
    'scenarioTitle', 'Eksekusi langkah fungsional terstruktur (fixture proyek)',
    'expected', COALESCE(p_reference_expected, ''),
    'actual', 'Rencana tindakan tidak memiliki assertion akhir.',
    'evidenceSummary', '',
    'blockReason', 'Rencana tindakan fixture tidak memiliki langkah assertion yang tervalidasi.',
    'durationMs', GREATEST(0, floor(extract(epoch FROM (v_end - v_start)) * 1000)::integer),
    'startedAt', v_start,
    'finishedAt', v_end
  );
END; $$;

-- Update qa_create_uploaded_test_run to also persist optional action_plan and translation_reason (no client outcomes).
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
  v_action_plan jsonb;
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

    v_action_plan := CASE
      WHEN v_scenario_id = 'fixture_structured_steps' AND jsonb_typeof(rec->'actionPlan') = 'object' THEN rec->'actionPlan'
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

-- Update qa_create_test_run (existing job_version path) to also persist action_plan and translation_reason.
CREATE OR REPLACE FUNCTION public.qa_create_test_run(
  p_job uuid,
  p_deliverable uuid,
  p_version uuid,
  p_idempotency_key uuid,
  p_fingerprint text,
  p_note text DEFAULT '',
  p_cases jsonb DEFAULT '[]'::jsonb
) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE
  u uuid := public.qa_actor();
  existing_run public.qa_test_runs;
  existing_cases jsonb;
  v public.qa_artifact_versions;
  created_run public.qa_test_runs;
  created_cases jsonb;
  case_count integer;
  rec jsonb;
  idx integer := 0;
  v_scenario_id text;
  v_scenario_title text;
  v_action_plan jsonb;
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
    idempotency_key, request_fingerprint, note, total_cases
  ) VALUES (
    u, 'job_version', v.job_id, v.execution_id, v.deliverable_id, v.version_id,
    v.version_number, v.file_name, v.sha256,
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

    v_action_plan := CASE
      WHEN v_scenario_id = 'fixture_structured_steps' AND jsonb_typeof(rec->'actionPlan') = 'object' THEN rec->'actionPlan'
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

-- Update unified trusted execution RPC to dispatch structured action plans OR legacy fixture scenarios.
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

REVOKE ALL ON FUNCTION public.qa_execute_structured_fixture_plan(jsonb, boolean, text, text),
  public.qa_approved_fixture_scenario_title(text),
  public.qa_create_uploaded_test_run(text, integer, text, text, uuid, text, text, jsonb),
  public.qa_create_test_run(uuid, uuid, uuid, uuid, text, text, jsonb),
  public.qa_execute_testing_run(uuid)
  FROM PUBLIC, anon, authenticated;

GRANT EXECUTE ON FUNCTION public.qa_create_uploaded_test_run(text, integer, text, text, uuid, text, text, jsonb),
  public.qa_create_test_run(uuid, uuid, uuid, uuid, text, text, jsonb),
  public.qa_execute_testing_run(uuid) TO authenticated;

COMMIT;
