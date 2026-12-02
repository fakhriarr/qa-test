import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import type { SupabaseClient } from "@supabase/supabase-js";
import { localArtifactKeyExists, uploadLocalArtifact } from "../src/server/artifacts";
import { renderWorkbook } from "../src/server/testing-generator";

const jobId = "11111111-1111-4111-8111-111111111111";
const itemId = "22222222-2222-4222-8222-222222222222";
const key = "33333333-3333-4333-8333-333333333333";
const fingerprint = "a".repeat(64);

test("migrasi deliverable lokal owner-scoped, idempoten dan tidak mengubah job/webhook", () => {
  const sql = readFileSync(new URL("../supabase/migrations/014_local_initial_artifacts.sql", import.meta.url), "utf8");
  assert.match(sql, /PRIMARY KEY \(owner_id, generation_key\)/);
  assert.match(sql, /deliverable_id uuid NOT NULL UNIQUE REFERENCES public\.qa_artifacts/);
  assert.match(sql, /WHERE owner_id = u AND job_id = p_job AND deliverable_id = p_item FOR UPDATE/);
  assert.match(sql, /RAISE EXCEPTION 'IDEMPOTENCY_CONFLICT'/);
  assert.match(sql, /GRANT EXECUTE ON FUNCTION public\.qa_local_artifact_key_exists/);
  assert.match(sql, /TO authenticated;/);
  assert.doesNotMatch(sql, /(?:UPDATE|INSERT INTO|DELETE FROM) public\.qa_jobs/);
  assert.doesNotMatch(sql, /CREATE OR REPLACE FUNCTION public\.qa_reserve_artifact\(/);
});

test("upload awal lokal memakai RPC owner dan replay tidak menulis ulang", async () => {
  const bytes = await renderWorkbook("dashboard", "Synthetic", [], "2026-11-27T03:00:00.000Z");
  const row = {
    owner_id: "owner", job_id: jobId, execution_id: "44444444-4444-4444-8444-444444444444",
    deliverable_id: itemId, kind: "test_case", file_name: "generated.xlsx", size_bytes: bytes.length,
    sha256: "", ready_at: null as string | null, active_version_id: null, active_version_number: 0, document_status: "draft" as const,
  };
  const rpcs: string[] = [];
  const writes: string[] = [];
  const client = {
    rpc: (name: string, args: Record<string, unknown>) => {
      rpcs.push(name);
      return {
        single: async () => {
          if (name === "qa_reserve_local_artifact") {
            assert.equal(args.p_key, key);
            assert.equal(args.p_fingerprint, fingerprint);
            row.sha256 = String(args.p_sha);
            return { data: { ...row }, error: null };
          }
          assert.equal(name, "qa_finish_local_artifact");
          row.ready_at = "2026-11-27T03:01:00.000Z";
          row.active_version_number = 1;
          return { data: { ...row }, error: null };
        },
      };
    },
    storage: { from: (bucket: string) => ({
      upload: async (path: string) => { assert.equal(bucket, "qa-deliverables"); writes.push(path); return { error: null }; },
      download: async () => { throw new Error("unexpected download"); },
    }) },
  } as unknown as SupabaseClient;

  const created = await uploadLocalArtifact(client, jobId, itemId, key, fingerprint, "generated.xlsx", bytes);
  assert.equal(created.replay, false);
  assert.equal(created.deliverable.status, "ready");
  assert.equal(writes.length, 1);
  assert.equal(await localArtifactKeyExists(client, jobId, itemId, key, fingerprint), false);

  const replay = await uploadLocalArtifact(client, jobId, itemId, key, fingerprint, "generated.xlsx", bytes);
  assert.equal(replay.replay, true);
  assert.equal(writes.length, 1);
  assert.deepEqual(rpcs, [
    "qa_reserve_local_artifact", "qa_finish_local_artifact",
    "qa_local_artifact_key_exists", "qa_reserve_local_artifact",
  ]);
});

test("upload yang timeout setelah objek tersimpan diverifikasi sebelum finalisasi", async () => {
  const bytes = await renderWorkbook("dashboard", "Synthetic", [], "2026-11-27T03:00:00.000Z");
  const row = {
    owner_id: "owner", job_id: jobId, execution_id: "44444444-4444-4444-8444-444444444444",
    deliverable_id: itemId, kind: "test_case", file_name: "generated.xlsx", size_bytes: bytes.length,
    sha256: "", ready_at: null as string | null, active_version_id: null, active_version_number: 0, document_status: "draft" as const,
  };
  const client = {
    rpc: (name: string, args: Record<string, unknown>) => ({
      single: async () => {
        if (name === "qa_reserve_local_artifact") {
          row.sha256 = String(args.p_sha);
          return { data: { ...row }, error: null };
        }
        assert.equal(name, "qa_finish_local_artifact");
        assert.equal(args.p_sha, row.sha256);
        row.ready_at = "2026-11-27T03:01:00.000Z";
        return { data: { ...row }, error: null };
      },
    }),
    storage: { from: () => ({
      upload: async () => ({ error: { message: "synthetic timeout after persistence" } }),
      download: async () => ({ data: new Blob([new Uint8Array(bytes)]), error: null }),
    }) },
  } as unknown as SupabaseClient;
  const result = await uploadLocalArtifact(client, jobId, itemId, key, fingerprint, "generated.xlsx", bytes);
  assert.equal(result.replay, true);
  assert.equal(result.deliverable.status, "ready");
});

test("konflik key dan deliverable owner lain dipetakan tanpa akses Storage", async () => {
  let storageCalls = 0;
  const bytes = await renderWorkbook("dashboard", "Synthetic", [], "2026-11-27T03:00:00.000Z");
  const client = {
    rpc: (name: string) => name === "qa_local_artifact_key_exists"
      ? { data: null, error: { code: "PT409", message: "IDEMPOTENCY_CONFLICT" } }
      : { single: async () => ({ data: null, error: { code: "PT404", message: "ARTIFACT_NOT_FOUND" } }) },
    storage: { from: () => { storageCalls++; throw new Error("unexpected storage access"); } },
  } as unknown as SupabaseClient;
  await assert.rejects(localArtifactKeyExists(client, jobId, itemId, key, fingerprint), { status: 409, code: "IDEMPOTENCY_CONFLICT" });
  await assert.rejects(
    uploadLocalArtifact(client, jobId, itemId, key, fingerprint, "generated.xlsx", bytes),
    { status: 404, code: "ARTIFACT_NOT_FOUND" },
  );
  assert.equal(storageCalls, 0);
});
