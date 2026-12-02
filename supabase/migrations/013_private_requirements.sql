BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30s';

INSERT INTO storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
VALUES ('qa-requirements', 'qa-requirements', false, 3145728,
  ARRAY['application/pdf','application/vnd.openxmlformats-officedocument.wordprocessingml.document']);

CREATE POLICY qa_requirements_insert ON storage.objects FOR INSERT TO authenticated
  WITH CHECK (bucket_id = 'qa-requirements' AND (storage.foldername(name))[1] = (SELECT auth.uid())::text
    AND name ~ '^[0-9a-f-]{36}/[0-9a-f-]{36}\.(pdf|docx)$'
    AND EXISTS (SELECT 1 FROM public.qa_members WHERE user_id = (SELECT auth.uid()) AND active));
CREATE POLICY qa_requirements_select ON storage.objects FOR SELECT TO authenticated
  USING (bucket_id = 'qa-requirements' AND (storage.foldername(name))[1] = (SELECT auth.uid())::text
    AND EXISTS (SELECT 1 FROM public.qa_members WHERE user_id = (SELECT auth.uid()) AND active));
CREATE POLICY qa_requirements_select_fence ON storage.objects AS RESTRICTIVE FOR SELECT TO anon, authenticated
  USING (bucket_id <> 'qa-requirements' OR ((storage.foldername(name))[1] = (SELECT auth.uid())::text
    AND EXISTS (SELECT 1 FROM public.qa_members WHERE user_id = (SELECT auth.uid()) AND active)));
CREATE POLICY qa_requirements_insert_fence ON storage.objects AS RESTRICTIVE FOR INSERT TO anon, authenticated
  WITH CHECK (bucket_id <> 'qa-requirements' OR ((storage.foldername(name))[1] = (SELECT auth.uid())::text
    AND name ~ '^[0-9a-f-]{36}/[0-9a-f-]{36}\.(pdf|docx)$'
    AND EXISTS (SELECT 1 FROM public.qa_members WHERE user_id = (SELECT auth.uid()) AND active)));
CREATE POLICY qa_requirements_update_fence ON storage.objects AS RESTRICTIVE FOR UPDATE TO anon, authenticated
  USING (bucket_id <> 'qa-requirements') WITH CHECK (bucket_id <> 'qa-requirements');
CREATE POLICY qa_requirements_delete_fence ON storage.objects AS RESTRICTIVE FOR DELETE TO anon, authenticated
  USING (bucket_id <> 'qa-requirements');

COMMIT;
