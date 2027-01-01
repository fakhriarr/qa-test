import "./only";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import {
  BUG_HUNT_FIXTURE, bugHuntDispatchCommand, bugHuntListRunsQuery, bugHuntFixtureResult, bugHuntIdempotencyKey, bugHuntRevision,
  bugHuntStartRequest, createBugHuntDraft, replaceBugHuntDraft,
} from "../contracts/bug-hunt";
import { scanCommand } from "../contracts/hunt-scan";
import type { BugHuntRunBootstrap } from "../contracts/bootstrap";
import { createSession } from "./auth";
import { boundedBytes, parse, rawJsonBody, trustedRequest } from "./boundary";
import { BugHuntFixtureStore } from "./bug-hunt";
import { assertBugHuntCredential, BugHuntPersistentStore, handleBugHuntMachine } from "./bug-hunt-persistence";
import { BugHuntProofDeleteFault, bugHuntProofId, deleteBugHuntProofs, listBugHuntProofs } from "./bug-hunt-proofs";
import { bugHuntSha } from "./bug-hunt-xlsx";
import { readConfig } from "./config";
import { assert, Fault } from "./errors";
import { deepScan } from "./hunt-scan";
import { withServerTiming } from "./server-timing";
import { TESTING_XLSX_MAX_BYTES } from "./testing-xlsx";

const base = "/api/v1/bug-hunts";
const uuid = z.uuid();
const shaSchema = z.string().regex(/^[a-f0-9]{64}$/);
const multipartSchema = z.strictObject({
  file: z.instanceof(File), sha256: shaSchema, resultVersion: z.literal("1"),
});
const cacheHeaders = { "Cache-Control": "private, no-store" };
const fixtureHeaders = { ...cacheHeaders, "X-Bug-Hunt-Mode": "fixture" };

class InvalidFields extends Fault {
  constructor(public fields: Array<{ path: string; message: string }>) {
    super(400, "INVALID_REQUEST", "Field, tipe, atau batas nilai tidak sesuai kontrak.");
  }
}

async function body<T>(request: Request, schema: z.ZodType<T>): Promise<T> {
  const { json } = await rawJsonBody(request);
  const result = schema.safeParse(json);
  if (!result.success) throw new InvalidFields(result.error.issues.map(issue => ({
    path: issue.path.join("."), message: issue.message,
  })));
  return result.data;
}

async function reportBody(request: Request) {
  const contentType = request.headers.get("content-type") ?? "";
  assert(/^multipart\/form-data\s*;/i.test(contentType), 415, "MULTIPART_REQUIRED", "Gunakan multipart/form-data.");
  const raw = await boundedBytes(request, TESTING_XLSX_MAX_BYTES + 65536);
  const form = await new Response(new Uint8Array(raw), { headers: { "Content-Type": contentType } }).formData()
    .catch(() => { throw new Fault(400, "INVALID_MULTIPART", "Form multipart tidak valid."); });
  const entries = [...form.entries()];
  assert(entries.length === 3 && new Set(entries.map(([name]) => name)).size === 3,
    400, "INVALID_MULTIPART", "Field multipart harus unik dan lengkap.");
  const input = parse(multipartSchema, Object.fromEntries(entries));
  assert(input.file.name.toLowerCase().endsWith(".xlsx") && input.file.size,
    422, "INVALID_WORKBOOK", "Gunakan file XLSX yang berisi template fixture.");
  assert(input.file.size <= TESTING_XLSX_MAX_BYTES, 413, "BODY_TOO_LARGE", "XLSX melebihi 3 MiB.");
  return { bytes: Buffer.from(await input.file.arrayBuffer()), sha256: input.sha256 };
}

function workbookResponse(bytes: Buffer, fixture = true) {
  return new Response(new Uint8Array(bytes), { headers: {
    ...(fixture ? fixtureHeaders : cacheHeaders),
    "Content-Type": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
    "Content-Disposition": `attachment; filename="${BUG_HUNT_FIXTURE.reportName}"`,
    "X-Content-Type-Options": "nosniff",
    "X-Bug-Hunt-Sha256": bugHuntSha(bytes),
  } });
}

type HuntStore = BugHuntFixtureStore | BugHuntPersistentStore;

async function handleOwnedRequest(request: Request, url: URL, ownerId: string, store: HuntStore,
  reply: (value: unknown, status?: number) => Response): Promise<Response> {
  if (url.pathname === base + "/runs" && store instanceof BugHuntPersistentStore) {
    assert(request.method === "GET", 405, "METHOD_NOT_ALLOWED", "Gunakan GET.");
    const entries = [...url.searchParams];
    assert(new Set(entries.map(([name]) => name)).size === entries.length, 400, "INVALID_REQUEST", "Parameter query harus unik.");
    const query = parse(bugHuntListRunsQuery, Object.fromEntries(entries));
    return reply(query.view === "summary" ? await store.listRunSummaries(ownerId, query) : await store.listRuns(ownerId, query));
  }
  assert(!url.search, 400, "INVALID_REQUEST", "Parameter query tidak didukung.");
  const { method } = request;
  const path = url.pathname;
  if (path === base + "/drafts") {
    assert(method === "POST", 405, "METHOD_NOT_ALLOWED", "Method tidak diizinkan.");
    const { brief, targets } = await body(request, createBugHuntDraft);
    return reply(await store.createDraft(ownerId, brief, targets), 201);
  }
  if (path === base + "/origin-checks") {
    // Removed in policy v3: runs no longer need an origin check.
    throw new Fault(404, "ROUTE_NOT_FOUND", "Endpoint tidak ditemukan.");
  }
  const draft = path.match(/^\/api\/v1\/bug-hunts\/drafts\/([^/]+)(?:\/(scans|runs))?$/);
  if (draft) {
    const draftId = parse(uuid, draft[1]);
    if (draft[2] === "scans") {
      assert(method === "POST", 405, "METHOD_NOT_ALLOWED", "Method tidak diizinkan.");
      const input = await body(request, z.union([bugHuntRevision, scanCommand]));
      const { revision } = input;
      requireSupportedRevision(store, revision);
      if ("action" in input && process.env.QA_BUG_HUNT_DEEP_SCAN === "1" && store instanceof BugHuntPersistentStore) {
        return reply(await deepScan(store, ownerId, draftId, input));
      }
      assert(!("action" in input) || input.action === "begin", 409, "SCAN_EXPIRED", "Scan sudah berakhir.");
      return reply(await store.scan(ownerId, draftId, revision));
    }
    if (draft[2] === "runs") {
      assert(method === "POST", 405, "METHOD_NOT_ALLOWED", "Method tidak diizinkan.");
      const key = parse(bugHuntIdempotencyKey, request.headers.get("idempotency-key")).toLowerCase();
      const { revision, credential } = await body(request, bugHuntStartRequest);
      requireSupportedRevision(store, revision);
      if (credential) {
        assert(!(store instanceof BugHuntFixtureStore), 409, "CREDENTIAL_HANDOFF_DISABLED", "Serah kredensial tidak tersedia di mode fixture.");
        // Origin and environment come from the draft this start would snapshot.
        assertBugHuntCredential((await store.getDraft(ownerId, draftId)).brief, credential);
      }
      const response = store instanceof BugHuntFixtureStore
        ? await store.start(ownerId, draftId, revision, key)
        : await store.start(ownerId, draftId, revision, key, credential);
      return reply(response, response.replay ? 200 : 201);
    }
    if (method === "GET") return reply(await store.getDraft(ownerId, draftId));
    assert(method === "PUT", 405, "METHOD_NOT_ALLOWED", "Method tidak diizinkan.");
    const { revision, brief, targets } = await body(request, replaceBugHuntDraft);
    requireSupportedRevision(store, revision);
    return reply(await store.replaceDraft(ownerId, draftId, revision, brief, targets));
  }
  const run = path.match(/^\/api\/v1\/bug-hunts\/runs\/([^/]+)(?:\/(report\.xlsx|dispatch|retry|reconcile|fixture\/result|fixture\/report))?$/);
  if (!run) throw new Fault(404, "ROUTE_NOT_FOUND", "Endpoint tidak ditemukan.");
  const runId = parse(uuid, run[1]);
  if (!(store instanceof BugHuntFixtureStore)) {
    if (run[2] === "dispatch" || run[2] === "retry" || run[2] === "reconcile") {
      assert(method === "POST", 405, "METHOD_NOT_ALLOWED", "Gunakan POST.");
      const { credential } = await body(request, bugHuntDispatchCommand);
      return reply(await store.dispatch(ownerId, runId, run[2], credential));
    }
    assert(!run[2] || run[2] === "report.xlsx", 404, "ROUTE_NOT_FOUND", "Endpoint tidak ditemukan.");
    assert(method === "GET", 405, "METHOD_NOT_ALLOWED", "Method tidak diizinkan.");
    if (run[2] === "report.xlsx") return workbookResponse(await store.downloadReport(ownerId, runId, readConfig()), false);
    return reply(await store.getRun(ownerId, runId));
  }
  // Reject other owners before reading uploads or generating a workbook.
  const current = store.getRun(ownerId, runId);
  if (run[2] === "fixture/result") {
    assert(method === "POST", 405, "METHOD_NOT_ALLOWED", "Method tidak diizinkan.");
    const { scenario, simulateUploadFailure } = await body(request, bugHuntFixtureResult);
    return reply(store.fixtureResult(ownerId, runId, scenario, simulateUploadFailure));
  }
  if (run[2] === "fixture/report") {
    if (method === "GET") return workbookResponse(await store.fixtureWorkbook(ownerId, runId));
    assert(method === "PUT", 405, "METHOD_NOT_ALLOWED", "Method tidak diizinkan.");
    const { bytes, sha256 } = await reportBody(request);
    return reply(await store.uploadReport(ownerId, runId, bytes, sha256));
  }
  assert(method === "GET", 405, "METHOD_NOT_ALLOWED", "Method tidak diizinkan.");
  if (run[2] === "report.xlsx") return workbookResponse(store.downloadReport(ownerId, runId));
  return reply(current);
}

function requireSupportedRevision(store: HuntStore, revision: number) {
  assert(store instanceof BugHuntFixtureStore || revision <= 2147483647,
    400, "INVALID_REQUEST", "Revisi draf melebihi batas.");
}

const fixtureStore = new BugHuntFixtureStore();

export const handleBugHunt = withServerTiming(handleBugHuntApi, path =>
  path === base + "/runs" || path.startsWith(base + "/runs/"));

async function handleBugHuntApi(request: Request): Promise<Response> {
  const dev = ["development", "test"].includes(process.env.NODE_ENV ?? "");
  const fixture = dev && process.env.QA_BUG_HUNT_FIXTURE === "1" && process.env.QA_BUG_HUNT_PERSISTENCE_PREVIEW !== "1";
  if ((!fixture && new URL(request.url).pathname.includes("/fixture/")) ||
    (dev && process.env.QA_BUG_HUNT_FIXTURE === "1" && process.env.QA_BUG_HUNT_PERSISTENCE_PREVIEW === "1")) {
    return Response.json({ error: { code: "ROUTE_NOT_FOUND", message: "Endpoint tidak ditemukan." } }, { status: 404, headers: cacheHeaders });
  }
  const headers = fixture ? fixtureHeaders : { ...cacheHeaders, "X-Bug-Hunt-Mode": "production" };
  const reply = (value: unknown, status = 200) => Response.json(value, { status, headers });
  let session: ReturnType<typeof createSession> | undefined;
  try {
    const config = readConfig();
    trustedRequest(request, config.origin);
    session = createSession(request, config);
    const user = await session.requireUser();
    const url = new URL(request.url);
    const store = fixture ? fixtureStore : new BugHuntPersistentStore(session.client);
    const bootstrap = url.pathname.match(/^\/api\/v1\/bug-hunts\/runs\/([^/]+)\/bootstrap$/);
    if (bootstrap && store instanceof BugHuntPersistentStore) {
      assert(request.method === "GET", 405, "METHOD_NOT_ALLOWED", "Gunakan GET.");
      assert(!url.search, 400, "INVALID_REQUEST", "Parameter query tidak didukung.");
      const runId = parse(uuid, bootstrap[1]);
      // Keep getRun's 404 authoritative even if the parallel proof lookup also fails.
      const proofs = listBugHuntProofs(session.client, config, runId).then(
        ({ proofs }) => ({ ok: true as const, proofs }),
        (error: unknown) => ({ ok: false as const, error }),
      );
      const [run, result] = await Promise.all([store.getRun(user.id, runId), proofs]);
      if (!result.ok) throw result.error;
      const payload: BugHuntRunBootstrap = { user, run, proofs: result.proofs };
      return session.apply(reply(payload));
    }
    const proofs = url.pathname.match(/^\/api\/v1\/bug-hunts\/runs\/([^/]+)\/proofs(?:\/([^/]+))?$/);
    if (proofs && !fixture) {
      assert(!url.search, 400, "INVALID_REQUEST", "Parameter query tidak didukung.");
      const runId = parse(uuid, proofs[1]).toLowerCase();
      const publicId = proofs[2] ?? null;
      assert(publicId === null || bugHuntProofId.test(publicId), 422, "INVALID_PROOF_ID", "ID gambar bukti tidak valid.");
      if (request.method === "GET" && publicId === null) {
        return session.apply(reply(await listBugHuntProofs(session.client, config, runId)));
      }
      assert(request.method === "DELETE", 405, "METHOD_NOT_ALLOWED", "Method tidak diizinkan.");
      await boundedBytes(request, 0).catch(() => {
        throw new Fault(400, "INVALID_REQUEST", "Body tidak didukung.");
      });
      const { data } = await session.client.auth.getSession();
      assert(data.session?.access_token, 401, "AUTH_REQUIRED", "Sesi berakhir. Silakan login kembali.");
      const result = await deleteBugHuntProofs(config, data.session.access_token, runId, publicId);
      return session.apply(publicId === null ? reply(result, result.failed.length ? 207 : 200) :
        reply({ deleted: result.deletedCount > 0 }));
    }
    return session.apply(await handleOwnedRequest(request, url, user.id, store, reply));
  } catch (error) {
    const fault = error instanceof Fault ? error : new Fault(503, "SERVICE_UNAVAILABLE", "Layanan Bug Hunt belum tersedia.");
    const fields = error instanceof InvalidFields ? error.fields : undefined;
    const details = error instanceof BugHuntProofDeleteFault ? error.details : undefined;
    const response = reply({ error: { code: fault.code, message: fault.message, requestId: randomUUID(), fields, details } }, fault.status);
    return session ? session.apply(response) : response;
  }
}

export async function handleBugHuntCallback(request: Request): Promise<Response> {
  try { return await handleBugHuntMachine(request); }
  catch (error) {
    const fault = error instanceof Fault ? error : new Fault(503, "SERVICE_UNAVAILABLE", "Layanan Bug Hunt belum tersedia.");
    return Response.json({ error: { code: fault.code, message: fault.message, requestId: randomUUID() } },
      { status: fault.status, headers: cacheHeaders });
  }
}
