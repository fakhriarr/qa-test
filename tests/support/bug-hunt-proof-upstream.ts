import assert from "node:assert/strict";
import { createHmac, randomUUID } from "node:crypto";
import { bugHuntCallbackToken, bugHuntReportToken, bugHuntStorageCapability } from "../../src/server/bug-hunt-webhook";
import { bugHuntSha } from "../../src/server/bug-hunt-xlsx";
import { readBugHuntWebhookConfig } from "../../src/server/config";

export const samplePng = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aTXYAAAAASUVORK5CYII=", "base64",
);
export function proofForm(bytes = samplePng, type = "image/png", name = "proof.png", sha = bugHuntSha(bytes)) {
  const form = new FormData();
  form.set("file", new File([new Uint8Array(bytes)], name, { type }));
  form.set("sha256", sha);
  return form;
}

export const proofTestEnv = {
  NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY: "sb_publishable_test",
  QA_BUG_HUNT_WEBHOOK_URL: "https://webhook.example.test/dispatch",
  QA_BUG_HUNT_WEBHOOK_SECRET: "synthetic-webhook",
  QA_BUG_HUNT_CALLBACK_SECRET: "synthetic-callback",
  QA_BUG_HUNT_PROOF_CAPABILITY_SECRET: Buffer.alloc(32, 7).toString("base64url"),
};

type ProofRow = {
  publicId: string; objectName: string; bugId: string; ready: boolean; deleting: boolean;
  mimeType: string; sizeBytes: number; sha256: string; readCapHash: string;
};

export function proofUpstream() {
  const runId = randomUUID(), snapshotId = randomUUID(), owner = randomUUID(), other = randomUUID();
  const webhook = readBugHuntWebhookConfig(proofTestEnv);
  const callbackToken = bugHuntCallbackToken(webhook.callbackKeyMaterial, runId, snapshotId);
  const token = bugHuntReportToken(callbackToken, runId);
  const rows = new Map<string, ProofRow>(), objects = new Map<string, Buffer>();
  const state = { status: "dispatched", count: 0, rejectUpload: false, rejectFinish: false, claimUpload: true,
    uploadCalls: 0, failDeleteFor: new Set<string>(), forgetDeleteFor: new Set<string>(), forceLimit: false,
    readCalls: 0, finishDeleteCalls: 0, forgetFinishDelete: false, report: null as Buffer | null };
  const uploadPath = `/api/v1/callbacks/bug-hunt/runs/${runId}/proofs/`;
  const ownerPath = `/api/v1/bug-hunts/runs/${runId}/proofs`;
  const machineCap = bugHuntStorageCapability(webhook.callbackKeyMaterial, runId);

  function session(upstreamOrigin: string, user = "owner") {
    const data = { access_token: "fixture-" + user, refresh_token: "fixture-refresh",
      expires_at: Math.floor(Date.now() / 1000) + 3600, user: { id: user === "owner" ? owner : other } };
    const storageKey = new URL(upstreamOrigin).hostname.split(".")[0];
    return `sb-${storageKey}-auth-token=base64-` + Buffer.from(JSON.stringify(data)).toString("base64url");
  }

  async function fetchUpstream(request: Request): Promise<Response> {
    const { pathname } = new URL(request.url), h = request.headers, actor = h.get("authorization");
    const error = (status: number, message: string) => Response.json({ code: "PT" + status, message }, { status });
    const readKey = (name: string) => h.get(name) ?? "";
    const expectedCap = (operation: "read" | "delete", id: string) => createHmac("sha256",
      Buffer.from(proofTestEnv.QA_BUG_HUNT_PROOF_CAPABILITY_SECRET, "base64url"))
      .update(`qa-bug-hunt:proof:${operation}:v1:${id}`).digest("hex");
    const machine = h.get("x-qa-storage-capability") === machineCap;
    const mayRead = (row: ProofRow) => row.ready && !row.deleting && readKey("x-qa-proof-id") === row.publicId &&
      bugHuntSha(Buffer.from(readKey("x-qa-proof-read-capability"))) === row.readCapHash;
    const mayDelete = actor === "Bearer fixture-owner" && readKey("x-qa-proof-delete-run") === runId &&
      readKey("x-qa-proof-delete-capability") === expectedCap("delete", runId);

    if (pathname === "/auth/v1/user") return Response.json({ id: actor === "Bearer fixture-owner" ? owner : other });
    if (pathname === "/rest/v1/qa_members") return Response.json([{ active: true }]);
    if (pathname.startsWith("/rest/v1/rpc/")) {
      const rpc = pathname.split("/").at(-1), input = await request.json();
      if (rpc === "qa_bug_hunt_resolve_proof") {
        assert.equal(h.get("cookie"), null);
        const row = rows.get(input.p_public_id);
        return Response.json(row && mayRead(row) ? {
          objectName: row.objectName, mimeType: row.mimeType, sha256: row.sha256, sizeBytes: row.sizeBytes,
        } : null);
      }
      if (rpc === "qa_bug_hunt_list_proofs") {
        if (actor !== "Bearer fixture-owner" || input.p_run_id !== runId) return error(404, "NOT_FOUND");
        return Response.json([...rows.values()].sort((a, b) => a.bugId < b.bugId ? -1 : 1).map(row => ({
          publicId: row.publicId, bugId: row.bugId, mimeType: row.mimeType, sizeBytes: row.sizeBytes,
          createdAt: "2027-01-01T10:00:00+00:00", readyAt: row.ready ? "2027-01-01T10:10:00+00:00" : null,
          state: row.deleting ? "deleting" : row.ready ? "ready" : "pending",
        })));
      }
      if (rpc === "qa_bug_hunt_begin_proof_delete" || rpc === "qa_bug_hunt_finish_proof_delete") {
        if (!mayDelete || input.p_run_id !== runId) return error(404, "NOT_FOUND");
        if (rpc === "qa_bug_hunt_begin_proof_delete") {
          return Response.json([...rows.values()].filter(row => !input.p_public_id || row.publicId === input.p_public_id)
            .map(row => {
              row.deleting = true;
              return { publicId: row.publicId, bugId: row.bugId, objectName: row.objectName,
                hadObject: row.ready || objects.has(row.objectName) };
            }));
        }
        state.finishDeleteCalls++;
        const removed = input.p_public_ids.filter((id: string) => {
          const row = rows.get(id);
          return row?.deleting && !objects.has(row.objectName) && rows.delete(id);
        });
        if (state.forgetFinishDelete) {
          state.forgetFinishDelete = false;
          return error(503, "PROOF_STORAGE_UNAVAILABLE");
        }
        return Response.json(removed);
      }
      if (rpc === "qa_apply_bug_hunt_callback") {
        assert.equal(input.p_callback_token, callbackToken);
        state.status = "report_pending";
        state.count = input.p_event.result.verifiedBugCount;
        return Response.json({ runId, status: state.status });
      }
      if (!machine || input.p_run_id !== runId) return error(401, "UNAUTHORIZED_CALLBACK");
      if (rpc === "qa_bug_hunt_upload_context") {
        return Response.json({ snapshotId, status: state.status, verifiedBugCount: state.count });
      }
      if (rpc === "qa_reserve_bug_hunt_artifact") {
        return Response.json({ replay: false, artifact: { object_name: "test/report.xlsx", ready_at: null } });
      }
      if (rpc === "qa_finish_bug_hunt_artifact") {
        assert.ok(state.report);
        state.status = "ready";
        return Response.json({ replay: false, artifact: { file_name: "Bug Report.xlsx", sha256: input.p_sha,
          size_bytes: state.report.length, ready_at: "2027-01-01T10:10:00Z" } });
      }
      if (rpc === "qa_bug_hunt_reserve_proof") {
        const existing = [...rows.values()].find(row => row.bugId === input.p_bug_id);
        if (existing?.deleting) return error(409, "PROOF_DELETING");
        if (existing && existing.sha256 !== input.p_sha) return error(409, "PROOF_CONFLICT");
        if (existing) return Response.json(existing);
        if (state.forceLimit || rows.size === 500) return error(409, "PROOF_LIMIT_REACHED");
        const id = input.p_candidate_public_id;
        assert.match(id, /^[A-Za-z0-9_-]{42}[AEIMQUYcgkosw048]$/);
        assert.equal(input.p_read_cap_hash, bugHuntSha(Buffer.from(expectedCap("read", id))));
        assert.equal(input.p_delete_cap_hash, bugHuntSha(Buffer.from(expectedCap("delete", runId))));
        const row = {
          publicId: id, objectName: "proofs/" + randomUUID(), bugId: input.p_bug_id, ready: false, deleting: false,
          mimeType: input.p_mime, sizeBytes: input.p_size, sha256: input.p_sha, readCapHash: input.p_read_cap_hash,
        };
        rows.set(id, row);
        return Response.json(row);
      }
      const row = rows.get(input.p_public_id);
      if (!row || row.deleting) return error(409, "PROOF_DELETING");
      if (rpc === "qa_bug_hunt_claim_proof_upload") return Response.json(!row.ready && state.claimUpload);
      if (rpc === "qa_bug_hunt_finish_proof") {
        if (state.rejectFinish || !objects.has(row.objectName)) return error(503, "PROOF_STORAGE_UNAVAILABLE");
        const replay = row.ready;
        row.ready = true;
        return Response.json({ replay });
      }
    }
    const proofStorage = "/storage/v1/object/qa-bug-hunt-proofs";
    if (pathname === proofStorage && request.method === "DELETE") {
      assert.ok(mayDelete);
      const { prefixes } = await request.json();
      if (prefixes.some((path: string) => state.failDeleteFor.has(path))) return error(503, "STORAGE_FAILURE");
      return Response.json(prefixes.flatMap((name: string) => {
        if (state.forgetDeleteFor.has(name) || !objects.delete(name)) return [];
        return [{ name }];
      }));
    }
    if (pathname.startsWith(proofStorage + "/")) {
      const objectName = pathname.slice(proofStorage.length + 1);
      const row = rows.get(readKey("x-qa-proof-id"));
      if (!row || row.deleting || row.objectName !== objectName) return error(404, "MISSING");
      if (request.method === "POST") {
        assert.ok(machine);
        assert.equal(h.get("x-upsert"), "false");
        assert.equal(h.get("content-type"), row.mimeType);
        state.uploadCalls++;
        if (state.rejectUpload) return error(503, "STORAGE_FAILURE");
        if (objects.has(objectName)) return error(409, "DUPLICATE");
        objects.set(objectName, Buffer.from(await request.arrayBuffer()));
        return Response.json({ Key: objectName, Id: randomUUID() });
      }
      if (!machine && !mayRead(row)) return error(404, "MISSING");
      state.readCalls++;
      const bytes = objects.get(objectName);
      return bytes ? new Response(new Uint8Array(bytes), { headers: { "content-type": row.mimeType } }) :
        error(404, "MISSING");
    }
    if (pathname === "/storage/v1/object/qa-bug-hunt-reports/test/report.xlsx") {
      assert.ok(machine);
      assert.equal(request.method, "POST");
      state.report = Buffer.from(await request.arrayBuffer());
      return Response.json({ Key: "test/report.xlsx", Id: randomUUID() });
    }
    assert.fail("Unexpected upstream " + request.method + " " + pathname);
  }
  return { runId, snapshotId, token, callbackToken, state, rows, objects, session, uploadPath, ownerPath, fetchUpstream };
}
