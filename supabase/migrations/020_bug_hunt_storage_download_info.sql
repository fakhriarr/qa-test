BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30s';

-- Mirror migration 005 for qa-bug-hunt-reports: Supabase Storage Smart CDN prechecks private
-- object downloads via /object/info/authenticated/* and /object/info/*, setting storage.operation()
-- to 'object.get_authenticated_info' (or HEAD/info equivalents) before 'object.get_authenticated'.
-- Allow only single-object authenticated info/head/get operations while keeping list, public,
-- signed-URL, update, and delete blocked.
CREATE OR REPLACE FUNCTION public.qa_bug_hunt_storage_allowed(p_name text, p_write boolean) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = '' AS $$
  SELECT EXISTS(SELECT 1 FROM public.qa_bug_hunt_artifacts a
    JOIN public.qa_bug_hunt_runs r USING(run_id,owner_id)
    JOIN public.qa_members m ON m.user_id=a.owner_id AND m.active
    LEFT JOIN public.qa_bug_hunt_artifact_caps c USING(run_id,owner_id)
    WHERE a.object_name=p_name AND (
      (NOT p_write
        AND storage.allow_any_operation(ARRAY[
          'object.get_authenticated',
          'object.get_authenticated_info',
          'object.head_authenticated_info',
          'object.info_authenticated'
        ])
        AND r.status='ready'
        AND a.ready_at IS NOT NULL
        AND a.owner_id=(SELECT auth.uid()))
      OR ((SELECT auth.uid()) IS NULL AND c.secret_hash=public.qa_bug_hunt_storage_cap_hash()
        AND ((p_write AND r.status='report_pending' AND a.ready_at IS NULL) OR
          (NOT p_write AND r.status IN ('report_pending','ready'))))))
$$;

ALTER POLICY qa_bug_hunt_storage_select_fence ON storage.objects
  USING (bucket_id <> 'qa-bug-hunt-reports' OR (
    storage.allow_any_operation(ARRAY[
      'object.get_authenticated',
      'object.get_authenticated_info',
      'object.head_authenticated_info',
      'object.info_authenticated',
      'object.upload'
    ])
    AND public.qa_bug_hunt_storage_allowed(name, false)));

REVOKE ALL ON FUNCTION public.qa_bug_hunt_storage_allowed(text, boolean) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.qa_bug_hunt_storage_allowed(text, boolean) TO anon, authenticated;

COMMIT;
