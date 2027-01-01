import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { test, type TestContext } from "node:test";
import ExcelJS from "exceljs";
import { BUG_HUNT_COLUMNS, BUG_HUNT_ZERO_MESSAGE, bugHuntCallback } from "../src/contracts/bug-hunt";
import { BUG_HUNT_PROOF_MAX_BYTES } from "../src/contracts/bug-hunt-proofs";
import { handleBugHunt, handleBugHuntCallback } from "../src/server/bug-hunt-api";
import { handleBugHuntProofUpload, handlePublicBugHuntProof } from "../src/server/bug-hunt-proofs";
import { bugHuntSha, validateBugHuntReportXlsx } from "../src/server/bug-hunt-xlsx";
import { signCallbackPayload } from "../src/server/webhook";
import { proofForm, proofTestEnv, proofUpstream, samplePng } from "./support/bug-hunt-proof-upstream";

const origin = "https://dashboard.example.test", upstreamOrigin = "https://test-db.example.test";
const host = new URL(origin).host;

function setup(t: TestContext) {
  const values = { ...proofTestEnv, QA_APP_ORIGIN: origin, NEXT_PUBLIC_SUPABASE_URL: upstreamOrigin };
  const old = Object.fromEntries(Object.keys(values).map(key => [key, process.env[key]]));
  Object.assign(process.env, values);
  t.after(() => {
    for (const [key, value] of Object.entries(old)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
  const upstream = proofUpstream();
  t.mock.method(globalThis, "fetch", async (input: string | Request | URL, init?: RequestInit) => {
    const request = new Request(input, init);
    assert.equal(new URL(request.url).origin, upstreamOrigin);
    return upstream.fetchUpstream(request);
  });
  const upload = (bugId: string, form: BodyInit = proofForm(), extra: Record<string, string> = {}) =>
    handleBugHuntProofUpload(new Request(origin + upstream.uploadPath + bugId, { method: "PUT", body: form,
      headers: { host, authorization: "Bearer " + upstream.token, ...extra } }));
  const read = (url: string, method = "GET") => handlePublicBugHuntProof(new Request(url, { method }));
  const owned = (method: string, ending = "", user = "owner", requestOrigin = origin) => {
    const headers: Record<string, string> = { host, origin: requestOrigin };
    if (user) headers.cookie = upstream.session(upstreamOrigin, user);
    return handleBugHunt(new Request(origin + upstream.ownerPath + ending, { method, headers }));
  };
  return { ...upstream, upload, read, owned };
}

async function expectError(response: Response, status: number, code: string) {
  assert.equal(response.status, status);
  const body = await response.json();
  assert.equal(body.error.code, code);
  assert.match(body.error.requestId, /^[0-9a-f-]{36}$/);
  assert.match(response.headers.get("cache-control")!, /no-store/);
}

const publicHeaders = {
  "content-disposition": "inline",
  "x-content-type-options": "nosniff",
  "content-security-policy": "default-src 'none'; sandbox",
  "x-robots-tag": "noindex, nofollow",
  "referrer-policy": "no-referrer",
  "cache-control": "no-store",
};

test("proof upload validates machine credentials, result, multipart, signatures, size and digest", async t => {
  const fixture = setup(t);
  const { upload, state } = fixture;
  await expectError(await upload("BH-001", "invalid body", { authorization: "" }), 401, "UNAUTHORIZED_CALLBACK");
  await expectError(await upload("BH-001", "invalid body", { authorization: "Bearer " + "0".repeat(64) }), 401, "UNAUTHORIZED_CALLBACK");
  for (const extra of [{ cookie: "session=no" }, { origin }, { cookie: "" }] as Record<string, string>[]) {
    await expectError(await upload("BH-001", "invalid body", extra), 403, "MACHINE_REQUEST_REQUIRED");
  }
  await expectError(await upload("BH-001", "invalid body", { host: "different.example.test" }), 403, "HOST_NOT_ALLOWED");
  await expectError(await upload("BH-001"), 409, "PROOF_NOT_READY");
  state.status = "report_pending";
  for (const invalid of ["BH%2F001", "x".repeat(65), "%252D", "%0A", "%GG", "name_0"]) {
    await expectError(await upload(invalid), 422, "INVALID_PROOF_ID");
  }
  for (const type of ["text/plain", "multipart/form-data; boundary=broken"]) {
    await expectError(await upload("BH-001", "invalid body", { "content-type": type }), 422, "INVALID_MULTIPART");
  }
  for (const name of ["file", "sha256", "other"]) {
    const form = proofForm(); form.append(name, "extra");
    await expectError(await upload("BH-001", form), 422, "INVALID_MULTIPART");
  }
  for (const invalid of ["<html>not an image</html>", "<svg xmlns='http://www.w3.org/2000/svg'/>", ""]) {
    await expectError(await upload("BH-001", proofForm(Buffer.from(invalid))), 422, "INVALID_PROOF_IMAGE");
  }
  await expectError(await upload("BH-001", proofForm(samplePng.subarray(0, 20))), 422, "INVALID_PROOF_IMAGE");
  await expectError(await upload("BH-001", proofForm(samplePng, "image/jpeg")), 422, "INVALID_PROOF_IMAGE");
  await expectError(await upload("BH-001", proofForm(samplePng, "image/png", "proof.jpeg")), 422, "INVALID_PROOF_IMAGE");
  await expectError(await upload("BH-001", proofForm(samplePng, "image/png", "proof.png", "F".repeat(64))), 422, "INVALID_MULTIPART");
  await expectError(await upload("BH-001", proofForm(samplePng, "image/png", "proof.png", "0".repeat(64))), 422, "HASH_MISMATCH");
  for (const length of [BUG_HUNT_PROOF_MAX_BYTES + 1, BUG_HUNT_PROOF_MAX_BYTES + 65_536]) {
    const large = Buffer.alloc(length); samplePng.copy(large);
    await expectError(await upload("BH-001", proofForm(large)), 413, "BODY_TOO_LARGE");
  }
  assert.equal(state.uploadCalls, 0);
  const max = Buffer.alloc(BUG_HUNT_PROOF_MAX_BYTES); samplePng.copy(max);
  assert.equal((await upload("%42H-001", proofForm(max))).status, 200);
});

test("proof upload accepts JPEG/WebP signatures and limits replay to matching bytes", async t => {
  const { upload, state } = setup(t);
  state.status = "ready";
  const jpeg = Buffer.from([255, 216, 255, 224, 0, 2, 255, 217]);
  const webp = Buffer.from("5249464612000000574542505650384c050000002f0000000000", "hex");
  for (const [index, bytes, type, filename] of [[1, jpeg, "image/jpeg", "sample.JPG"],
    [2, webp, "image/webp", "sample.WebP"]] as const) {
    const id = "BH-00" + index;
    const first = await upload(id, proofForm(bytes, type, filename));
    assert.equal(first.status, 200);
    const value = await first.json();
    assert.equal(value.replay, false);
    assert.deepEqual(await (await upload(id, proofForm(bytes, type, filename))).json(), { ...value, replay: true });
    await expectError(await upload(id), 409, "PROOF_CONFLICT");
  }
  const shortWebp = Buffer.from(webp); shortWebp.writeUInt32LE(12, 4);
  await expectError(await upload("BH-003", proofForm(shortWebp, "image/webp", "proof.webp")), 422, "INVALID_PROOF_IMAGE");
  state.forceLimit = true;
  await expectError(await upload("BH-501"), 409, "PROOF_LIMIT_REACHED");
});

test("proofs recover reservations and ambiguous uploads, validate public bytes, and hide deleted generations", async t => {
  const { upload, read, owned, state, rows, objects } = setup(t);
  state.status = "report_pending";
  state.rejectUpload = true;
  await expectError(await upload("BH-001"), 503, "PROOF_STORAGE_UNAVAILABLE");
  const pending = (await (await owned("GET")).json()).proofs[0];
  const url = origin + "/proof/" + pending.publicId;
  assert.equal(pending.publicUrl, null);
  const expected404 = await read(origin + "/proof/invalid");
  assert.equal(expected404.status, 404);
  assert.equal(await expected404.text(), "Not found\n");
  assert.equal(await (await read(url)).text(), "Not found\n");
  state.rejectUpload = false;
  state.rejectFinish = true;
  await expectError(await upload("BH-001"), 503, "PROOF_STORAGE_UNAVAILABLE");
  state.rejectFinish = false;
  state.claimUpload = false; // Storage without a trigger: the existing writer already stored these bytes.
  const recovered = await upload("BH-001");
  assert.equal(recovered.status, 200);
  assert.equal((await recovered.json()).replay, false);
  assert.equal(state.uploadCalls, 2);
  const picture = await read(url);
  assert.equal(picture.status, 200);
  for (const [header, value] of Object.entries(publicHeaders)) assert.equal(picture.headers.get(header), value);
  assert.equal(picture.headers.get("content-type"), "image/png");
  assert.deepEqual(Buffer.from(await picture.arrayBuffer()), samplePng);
  const head = await read(url, "HEAD");
  assert.equal(head.status, 200);
  assert.equal(await head.text(), "");
  assert.deepEqual([...head.headers], [...picture.headers]);
  const corrupt = rows.get(pending.publicId)!;
  objects.set(corrupt.objectName, Buffer.alloc(samplePng.length));
  assert.equal((await read(url)).status, 503);
  objects.set(corrupt.objectName, samplePng);
  const secret = process.env.QA_BUG_HUNT_CALLBACK_SECRET;
  process.env.QA_BUG_HUNT_CALLBACK_SECRET = "rotated-synthetic-key";
  assert.equal((await read(url)).status, 200);
  process.env.QA_BUG_HUNT_CALLBACK_SECRET = secret;
  await expectError(await owned("GET", "", "other"), 404, "NOT_FOUND");
  assert.equal((await owned("GET", "", "")).status, 401);
  assert.equal((await owned("DELETE", "/" + pending.publicId, "owner", "https://elsewhere.test")).status, 403);
  state.failDeleteFor.add(corrupt.objectName);
  await expectError(await owned("DELETE", "/" + pending.publicId), 503, "PROOF_DELETE_FAILED");
  assert.ok(rows.has(pending.publicId));
  assert.equal(state.finishDeleteCalls, 0);
  await expectError(await upload("BH-001"), 409, "PROOF_DELETING");
  for (const value of [url, origin + "/proof/" + randomBytes(32).toString("base64url")]) {
    const response = await read(value);
    assert.equal(response.status, 404);
    assert.deepEqual([...response.headers], [...expected404.headers]);
    assert.equal(await response.text(), "Not found\n");
  }
  state.failDeleteFor.clear();
  state.forgetFinishDelete = true;
  assert.deepEqual(await (await owned("DELETE", "/" + pending.publicId)).json(), { deleted: true });
  assert.equal(state.finishDeleteCalls, 2);
  assert.deepEqual(await (await owned("DELETE", "/" + pending.publicId)).json(), { deleted: false });
  state.claimUpload = true;
  const fresh = await (await upload("BH-001")).json();
  assert.notEqual(fresh.proof.publicUrl, url);
  assert.equal((await read(fresh.proof.publicUrl)).status, 200);
  assert.equal((await read(url)).status, 404);
});

test("owner bulk delete reports partial confirmation and retains unresolved metadata", async t => {
  const { upload, owned, rows, state } = setup(t);
  state.status = "ready";
  for (const id of ["BH-002", "BH-001"]) assert.equal((await upload(id)).status, 200);
  const listed = await (await owned("GET")).json();
  assert.deepEqual(listed.proofs.map((p: { bugId: string }) => p.bugId), ["BH-001", "BH-002"]);
  const uncertain = [...rows.values()].find(row => row.bugId === "BH-002")!;
  state.forgetDeleteFor.add(uncertain.objectName);
  const removed = await owned("DELETE");
  const expectedFailure = [{ publicId: uncertain.publicId, bugId: "BH-002", code: "PROOF_DELETE_UNCONFIRMED" }];
  assert.equal(removed.status, 207);
  assert.deepEqual(await removed.json(), { deletedCount: 1, failed: expectedFailure });
  assert.ok(rows.has(uncertain.publicId));
  const failed = await owned("DELETE");
  assert.equal(failed.status, 503);
  assert.deepEqual((await failed.json()).error.details, { deletedCount: 0, failed: expectedFailure });
});

for (const count of [3, 0]) {
  test(`result callback and 12-column Excel reach ready with ${count} Proof hyperlinks`, async t => {
    const { runId, snapshotId, callbackToken, token, state, upload, read } = setup(t);
    const result = { targets: [{ targetId: randomUUID(), status: "checked", reason: null }], verifiedBugCount: count,
      verifiedBugs: [], needsConfirmation: [], nextRunSuggestions: [], summaryMessage: count ? "Three findings" : BUG_HUNT_ZERO_MESSAGE };
    const envelope = { schemaVersion: 2, eventId: randomUUID(), runId, snapshotId, sequence: 2, status: "result_submitted", result };
    assert.equal(bugHuntCallback.safeParse({ ...envelope, proofUpload: {} }).success, false);
    assert.equal(bugHuntCallback.safeParse({ ...envelope, result: { ...result, verifiedBugCount: 500 } }).success, true);
    const raw = Buffer.from(JSON.stringify(envelope)), timestamp = String(Math.floor(Date.now() / 1000));
    const callback = await handleBugHuntCallback(new Request(origin + "/api/v1/callbacks/bug-hunt", { method: "POST",
      body: new Uint8Array(raw), headers: { host, "content-type": "application/json", "x-qa-timestamp": timestamp,
        "x-qa-signature": signCallbackPayload(callbackToken, timestamp, raw) } }));
    assert.equal(callback.status, 200);
    const workbook = new ExcelJS.Workbook(), sheet = workbook.addWorksheet("Staging");
    sheet.addRow([...BUG_HUNT_COLUMNS]);
    const links: string[] = [];
    for (let index = 0; index < count; index++) {
      const response = await upload("BH-00" + (index + 1));
      assert.equal(response.status, 200);
      const { publicUrl } = (await response.json()).proof;
      links.push(publicUrl);
      sheet.addRow(["Home", "1. Read label", "Wrong label", "Correct label", "", { text: "Proof", hyperlink: publicUrl },
        "High", "Open", "", "New", "Analyst", ""]);
    }
    const bytes = Buffer.from(await workbook.xlsx.writeBuffer());
    await validateBugHuntReportXlsx(bytes, count);
    assert.equal(state.status, "report_pending");
    const report = proofForm(bytes, "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", "Bug Report.xlsx");
    const uploaded = await handleBugHuntCallback(new Request(origin + `/api/v1/callbacks/bug-hunt/runs/${runId}/report`,
      { method: "PUT", body: report, headers: { host, authorization: "Bearer " + token } }));
    assert.equal(uploaded.status, 200);
    assert.equal(state.status, "ready");
    for (const url of links) assert.equal((await read(url)).status, 200);
  });
}
