import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import type { SupabaseClient } from "@supabase/supabase-js";
import { uploadPrivateRequirement } from "../src/server/requirements";

const owner = "11111111-1111-4111-8111-111111111111";
function request(file: File) {
  const form = new FormData(); form.set("file", file);
  return new Request("https://qa.example.invalid/api/v1/requirements", { method: "POST", body: form });
}
test("requirement disimpan hanya ke bucket privat di path pemilik", async () => {
  const writes: Array<{ bucket: string; path: string; data: Uint8Array }> = [];
  const client = { storage: { from: (bucket: string) => ({
    upload: async (path: string, data: Uint8Array) => { writes.push({ bucket, path, data }); return { error: null }; },
  }) } } as unknown as SupabaseClient;
  const result = await uploadPrivateRequirement(request(new File(["%PDF-1.7\nexample"], "example.pdf", { type: "application/pdf" })), client, owner);
  assert.equal(result.processingStatus, "not_processed");
  assert.equal(writes.length, 1);
  assert.equal(writes[0].bucket, "qa-requirements");
  assert.equal(writes[0].path, `${owner}/${result.fileId}.pdf`);
});

test("ekstensi dan signature tidak valid ditolak sebelum penyimpanan", async () => {
  let calls = 0;
  const client = { storage: { from: () => { calls++; throw new Error("unexpected storage access"); } } } as unknown as SupabaseClient;
  await assert.rejects(uploadPrivateRequirement(request(new File(["not pdf"], "file.pdf", { type: "application/pdf" })), client, owner));
  await assert.rejects(uploadPrivateRequirement(request(new File(["data"], "file.txt", { type: "text/plain" })), client, owner));
  assert.equal(calls, 0);
});


test("fence requirement tidak meminta izin baca qa_members dari role Storage", () => {
  const sql = readFileSync(new URL("../supabase/migrations/016_requirements_storage_policy_permissions.sql", import.meta.url), "utf8");
  assert.match(sql, /SECURITY DEFINER SET search_path = ''/u);
  assert.match(sql, /FROM public\.qa_members\s+WHERE user_id = \(SELECT auth\.uid\(\)\) AND active/u);
  const fences = sql.slice(sql.indexOf("ALTER POLICY"));
  assert.doesNotMatch(fences, /qa_members/u);
  assert.equal(fences.match(/public\.qa_current_storage_member_active\(\)/gu)?.length, 2);
  assert.equal(fences.match(/bucket_id <> 'qa-requirements'/gu)?.length, 2);
  assert.equal(fences.match(/storage\.foldername\(name\)/gu)?.length, 2);
});
