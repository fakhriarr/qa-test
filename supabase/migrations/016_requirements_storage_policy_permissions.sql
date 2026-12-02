BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30s';

-- PostgreSQL checks relation privileges even when another bucket satisfies the OR.
-- Keep qa_members private while exposing only the caller's active-membership predicate.
CREATE FUNCTION public.qa_current_storage_member_active() RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = '' AS $$
  SELECT EXISTS (
    SELECT 1 FROM public.qa_members
    WHERE user_id = (SELECT auth.uid()) AND active
  );
$$;

REVOKE ALL ON FUNCTION public.qa_current_storage_member_active() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.qa_current_storage_member_active() TO anon, authenticated;

ALTER POLICY qa_requirements_select_fence ON storage.objects
  USING (bucket_id <> 'qa-requirements' OR (
    (storage.foldername(name))[1] = (SELECT auth.uid())::text
    AND (SELECT public.qa_current_storage_member_active())
  ));

ALTER POLICY qa_requirements_insert_fence ON storage.objects
  WITH CHECK (bucket_id <> 'qa-requirements' OR (
    (storage.foldername(name))[1] = (SELECT auth.uid())::text
    AND name ~ '^[0-9a-f-]{36}/[0-9a-f-]{36}\.(pdf|docx)$'
    AND (SELECT public.qa_current_storage_member_active())
  ));

COMMIT;
