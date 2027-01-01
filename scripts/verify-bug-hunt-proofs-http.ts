import assert from "node:assert/strict";
import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { createServer } from "node:https";
import { createServer as createPortProbe } from "node:net";
import { once } from "node:events";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { proofForm, proofTestEnv, proofUpstream, samplePng } from "../tests/support/bug-hunt-proof-upstream";
import {
  assertTiming, perfOverview, perfRunBootstrap, perfRuns, perfSummary, perfTesting, perfUpstream, perfUser,
} from "../tests/support/backend-perf-upstream";

const temp = await mkdtemp(join(tmpdir(), "bug-hunt-proofs-http-"));
const certPath = join(temp, "certificate.pem"), keyPath = join(temp, "key.pem");
const host = "127.0.0.1";
const upstream = proofUpstream();
let fetchUpstream = upstream.fetchUpstream;
let child: ChildProcess | undefined;
let nextLog = "";
let mock: ReturnType<typeof createServer> | undefined;
const mockErrors: unknown[] = [];

async function stop() {
  if (!child || child.exitCode !== null || child.signalCode !== null) return;
  const exited = once(child, "exit");
  child.kill("SIGTERM");
  await exited;
}

try {
  execFileSync("openssl", [
    "req", "-x509", "-newkey", "rsa:2048", "-nodes", "-keyout", keyPath, "-out", certPath,
    "-days", "1", "-subj", "/CN=127.0.0.1", "-addext", "subjectAltName=IP:127.0.0.1",
  ], { stdio: "ignore" });
  mock = createServer({ cert: await readFile(certPath), key: await readFile(keyPath) }, async (request, response) => {
    try {
      const chunks: Buffer[] = [];
      for await (const chunk of request) chunks.push(chunk);
      const body = chunks.length ? new Uint8Array(Buffer.concat(chunks)) : undefined;
      const result = await fetchUpstream(new Request("https://" + request.headers.host + request.url,
        { method: request.method, headers: request.headers as HeadersInit, body }));
      response.writeHead(result.status, Object.fromEntries(result.headers));
      response.end(Buffer.from(await result.arrayBuffer()));
    } catch (error) {
      mockErrors.push(error);
      if (!response.headersSent) response.writeHead(500);
      response.end();
    }
  });
  mock.listen(0, host);
  await once(mock, "listening");
  const mockAddress = mock.address();
  assert.ok(mockAddress && typeof mockAddress === "object");
  const upstreamOrigin = `https://${host}:${mockAddress.port}`;
  const probe = createPortProbe();
  probe.listen(0, host);
  await once(probe, "listening");
  const address = probe.address();
  assert.ok(address && typeof address === "object");
  const { port } = address;
  await new Promise<void>((resolve, reject) => probe.close(error => error ? reject(error) : resolve()));
  const http = `http://${host}:${port}`, origin = `https://${host}:${port}`;
  const read = (path: string, method = "GET") => fetch(http + path, { method, redirect: "manual" });

  async function start(callbackSecret = proofTestEnv.QA_BUG_HUNT_CALLBACK_SECRET) {
    nextLog = "";
    child = spawn(process.execPath, ["node_modules/next/dist/bin/next", "start", "--hostname", host, "--port", String(port)], {
      env: { ...process.env, ...proofTestEnv, NODE_ENV: "production", NEXT_TELEMETRY_DISABLED: "1",
        NODE_EXTRA_CA_CERTS: certPath, NEXT_PUBLIC_SUPABASE_URL: upstreamOrigin, QA_APP_ORIGIN: origin,
        QA_BUG_HUNT_CALLBACK_SECRET: callbackSecret },
      stdio: ["ignore", "pipe", "pipe"],
    });
    const output = (bytes: Buffer) => { nextLog += bytes.toString(); };
    child.stdout?.on("data", output);
    child.stderr?.on("data", output);
    for (let attempt = 0; attempt < 80; attempt++) {
      if (child.exitCode !== null) break;
      const ready = await read("/proof/invalid").catch(() => null);
      if (ready?.status === 404 && await ready.text() === "Not found\n") return;
      await delay(250);
    }
    assert.fail("next start did not serve the built public proof route");
  }

  async function put(body: BodyInit, headers: HeadersInit = { authorization: `Bearer ${upstream.token}` }) {
    const response = await fetch(http + upstream.uploadPath + "BH-001", { method: "PUT", headers, body });
    assert.match(response.headers.get("content-type") ?? "", /^application\/json/);
    return response;
  }

  upstream.state.status = "report_pending";
  await start();
  for (const [status, code, body, headers] of [
    [401, "UNAUTHORIZED_CALLBACK", "bad", {}],
    [403, "MACHINE_REQUEST_REQUIRED", "bad", { origin }],
    [422, "INVALID_PROOF_IMAGE", proofForm(Buffer.from("<svg/>")), { authorization: `Bearer ${upstream.token}` }],
  ] as const) {
    const response = await put(body, headers);
    assert.equal(response.status, status);
    assert.equal((await response.json()).error.code, code);
  }
  upstream.state.rejectFinish = true;
  assert.equal((await put(proofForm())).status, 503);
  const id = [...upstream.rows.keys()][0];
  const proofPath = "/proof/" + id;
  const unknown = "/proof/" + randomBytes(32).toString("base64url");
  async function verify404(path: string) {
    const response = await read(path);
    assert.equal(response.status, 404);
    assert.equal(await response.text(), "Not found\n");
    assert.equal(response.headers.get("content-type"), "text/plain; charset=utf-8");
    assert.equal(response.headers.get("location"), null);
    assert.equal(response.headers.get("set-cookie"), null);
    assert.equal(response.headers.get("server-timing"), null);
    return Object.fromEntries([...response.headers].filter(([name]) => ["content-type", "content-disposition",
      "x-content-type-options", "content-security-policy", "x-robots-tag", "referrer-policy", "cache-control"].includes(name)));
  }
  const invalidHeaders = await verify404("/proof/invalid");
  assert.deepEqual(await verify404(unknown), invalidHeaders);
  assert.deepEqual(await verify404(proofPath), invalidHeaders);
  upstream.state.rejectFinish = false;
  const uploaded = await put(proofForm());
  assert.equal(uploaded.status, 200);
  const publication = await uploaded.json();
  assert.equal(publication.replay, false);
  assert.equal(publication.proof.publicUrl, origin + proofPath);
  const replay = await put(proofForm());
  assert.equal(replay.status, 200);
  assert.deepEqual(await replay.json(), { ...publication, replay: true });

  const required = {
    "content-type": "image/png", "content-disposition": "inline", "x-content-type-options": "nosniff",
    "content-security-policy": "default-src 'none'; sandbox", "x-robots-tag": "noindex, nofollow",
    "referrer-policy": "no-referrer", "cache-control": "no-store",
  };
  async function picture(method: "GET" | "HEAD") {
    const result = await read(proofPath, method);
    assert.equal(result.status, 200);
    for (const [header, value] of Object.entries(required)) assert.equal(result.headers.get(header), value);
    assert.equal(result.headers.get("location"), null);
    assert.equal(result.headers.get("set-cookie"), null);
    assert.equal(result.headers.get("server-timing"), null);
    assert.deepEqual(Buffer.from(await result.arrayBuffer()), method === "GET" ? samplePng : Buffer.alloc(0));
  }
  await picture("GET");
  await picture("HEAD");
  await stop();
  await start("rotated-callback-in-built-app");
  await picture("GET");

  const ownerRequest = (method: string, actor: string, requestOrigin: string, suffix = "") =>
    fetch(http + upstream.ownerPath + suffix, { method, headers: { origin: requestOrigin, cookie: upstream.session(upstreamOrigin, actor) } });
  assert.equal((await ownerRequest("GET", "other", origin)).status, 404);
  assert.equal((await ownerRequest("DELETE", "owner", "https://different.example.test", "/" + id)).status, 403);
  const unexpectedBody = await fetch(http + upstream.ownerPath + "/" + id, { method: "DELETE", body: "{}",
    headers: { origin, cookie: upstream.session(upstreamOrigin, "owner") } });
  assert.equal(unexpectedBody.status, 400);
  const removed = await ownerRequest("DELETE", "owner", origin, "/" + id);
  assert.equal(removed.status, 200, await removed.clone().text());
  assert.deepEqual(await removed.json(), { deleted: true });
  assert.deepEqual(await verify404(proofPath), invalidHeaders);
  assert.deepEqual(mockErrors, []);
  console.log("PASS next start + TLS mock: upload JSON 401/403/422/503/200/replay; public GET/HEAD 200 and uniform 404; callback key rotation; owner isolation, Origin check and delete");

  const perf = perfUpstream(upstreamOrigin);
  fetchUpstream = perf.fetchUpstream;
  for (const [path, expectedKeys] of [
    [perfOverview, ["bugHuntRuns", "drafts", "jobs", "runs", "user"]],
    [perfTesting, ["bugDrafts", "catalog", "environments", "runs", "user"]],
    [perfRunBootstrap, ["proofs", "run", "user"]],
    [perfRuns + "?view=summary", ["nextCursor", "runs"]],
  ] as const) {
    const response = await fetch(http + path, { headers: { cookie: perf.cookie() } });
    assert.match(response.headers.get("content-type") ?? "", /^application\/json/);
    assert.equal(response.status, 200, await response.clone().text());
    assertTiming(response);
    const payload = await response.json();
    assert.deepEqual(Object.keys(payload).sort(), [...expectedKeys]);
    if ("user" in payload) assert.deepEqual(payload.user, perfUser);
    if (path.includes("view=summary")) assert.deepEqual(payload.runs[0], perfSummary);
    console.log("PASS next start GET", path, "200 JSON");
  }
  assert.deepEqual(mockErrors, []);
} catch (error) {
  if (nextLog) console.error(nextLog.trim());
  throw error;
} finally {
  await stop();
  if (mock) await new Promise<void>(resolve => mock!.close(() => resolve()));
  await rm(temp, { recursive: true, force: true });
}
