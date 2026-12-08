BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30s';

-- 019: Bookmarklet scan import (Option A). DOM inventory pushed from a real laptop browser
-- for targets whose Cloudflare challenge blocks server-side fetch. Additive only; the scan
-- flow reads a row by start_url before falling back to server-side fetch or Deep Scan worker.
CREATE TABLE public.qa_bug_hunt_scan_imports (
  start_url text PRIMARY KEY CHECK (char_length(start_url) <= 2048),
  final_url text NOT NULL CHECK (char_length(final_url) <= 2048),
  payload jsonb NOT NULL CHECK (jsonb_typeof(payload) = 'object'),
  imported_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
ALTER TABLE public.qa_bug_hunt_scan_imports ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.qa_bug_hunt_scan_imports FROM PUBLIC, anon, authenticated;
-- anon SELECT exists so the upsert RETURNING clause passes; writes stay token-guarded in the app.
GRANT SELECT ON public.qa_bug_hunt_scan_imports TO authenticated, anon;
GRANT INSERT, UPDATE ON public.qa_bug_hunt_scan_imports TO anon;
CREATE POLICY qa_bug_hunt_scan_imports_read ON public.qa_bug_hunt_scan_imports FOR SELECT TO authenticated, anon
  USING (true);
CREATE POLICY qa_bug_hunt_scan_imports_insert ON public.qa_bug_hunt_scan_imports FOR INSERT TO anon
  WITH CHECK (true);
CREATE POLICY qa_bug_hunt_scan_imports_update ON public.qa_bug_hunt_scan_imports FOR UPDATE TO anon
  USING (true) WITH CHECK (true);

COMMIT;