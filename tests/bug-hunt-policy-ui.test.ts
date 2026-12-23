import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { HttpError } from "../src/components/api-client";
import { bugHuntClient, type HuntRun } from "../src/components/bug-hunt-client";
import {
  briefForRequest, credentialIssue, dummySubmitGate, focusDescription, focusLabel, focuses, LOGIN_GATED_COPY,
  originCheckKey, originRefusal, ORIGIN_NOT_TRUSTED_MESSAGE, plannedMode, prohibitionCredentialIssue, runMode,
  shouldClearDummyOption, startRefusal, type OriginCheckState,
} from "../src/components/bug-hunt-policy";
import { DummySubmitOption } from "../src/components/bug-hunt-policy-ui";
import BugHuntRun from "../src/components/bug-hunt-run";
import BugHuntWorkspace from "../src/components/bug-hunt-workspace";
import { dispatchAction } from "../src/components/bug-hunt-scope";
import { BUG_HUNT_CREDENTIALS_MESSAGE, BUG_HUNT_FOCUS, bugHuntBrief } from "../src/contracts/bug-hunt";

const url = "https://staging.contoh.id/";
const gateFor = (environmentId: string, check: OriginCheckState, extra: Partial<Parameters<typeof dummySubmitGate>[0]> = {}) =>
  dummySubmitGate({ environmentId, startUrl: url, supported: true, urlValid: true, check, ...extra });
const verified: OriginCheckState = { key: originCheckKey("staging", url), result: "verified_staging" };

test("pemilih fokus memuat enam fokus unik dengan label dan deskripsi, termasuk keamanan pasif", () => {
  assert.deepEqual([...focuses], [...BUG_HUNT_FOCUS]);
  assert.equal(new Set(focuses).size, 6);
  for (const focus of focuses) {
    assert.ok(focusLabel[focus].length > 0 && focusDescription[focus].length > 0, focus);
  }
  assert.match(focusDescription.passive_security, /^Keamanan pasif: header respons, atribut cookie, dan informasi yang terlihat; tanpa uji penyerangan\.$/);
  // Six selections (all focuses) satisfy the brief contract; legacy three-focus briefs without options still parse.
  const base = { environmentId: "staging", startUrl: url, prohibitions: [], instructions: "" };
  assert.ok(bugHuntBrief.safeParse({ ...base, focus: [...focuses] }).success);
  assert.ok(bugHuntBrief.safeParse({ ...base, focus: ["functional", "visual", "content"] }).success);
});

test("toggle dummy submit default mati dan hanya terbuka untuk staging terverifikasi", () => {
  assert.equal(gateFor("staging", verified).allowed, true);
  const brief = { environmentId: "staging", startUrl: url, prohibitions: [], instructions: "", focus: ["functional" as const] };
  assert.equal("options" in briefForRequest(brief, gateFor("staging", verified)), false, "default: tidak ada options");

  const locked = [
    ["production", gateFor("production", verified, { startUrl: url })],
    ["development", gateFor("development", verified)],
    ["origin tak terverifikasi", gateFor("staging", { key: originCheckKey("staging", url), result: "unverified" })],
    ["pemeriksaan gagal", gateFor("staging", { key: originCheckKey("staging", url), result: "error" })],
    ["sedang diperiksa", gateFor("staging", { key: originCheckKey("staging", url), result: "checking" })],
    ["hasil milik URL lain", gateFor("staging", { key: originCheckKey("staging", "https://lain.contoh.id/"), result: "verified_staging" })],
    ["belum ada environment", gateFor("", null)],
    ["URL tidak valid", gateFor("staging", verified, { urlValid: false })],
    ["klien tanpa preflight", gateFor("staging", verified, { supported: false })],
  ] as const;
  for (const [name, gate] of locked) {
    assert.equal(gate.allowed, false, name);
    assert.ok(gate.reason, name);
  }
  assert.match(gateFor("production", verified).reason!, /Production selalu read-only/);
  assert.match(gateFor("development", verified).reason!, /Hanya untuk staging tepercaya/);
});

test("opt-in otomatis dimatikan ketika syarat hilang, dan payload tidak memuat options", () => {
  const on = { environmentId: "staging", startUrl: url, prohibitions: [], instructions: "", focus: ["functional" as const],
    options: { submitDummyData: true } };
  const open = gateFor("staging", verified);
  assert.deepEqual(briefForRequest(on, open).options, { submitDummyData: true });
  assert.equal(shouldClearDummyOption(open, "staging"), false);
  // Origin berubah menjadi tak terverifikasi / environment production / URL tak valid -> payload tanpa options & opt-in dibuang.
  for (const [env, gate] of [
    ["staging", gateFor("staging", { key: originCheckKey("staging", url), result: "unverified" })],
    ["production", gateFor("production", verified)],
    ["staging", gateFor("staging", verified, { urlValid: false })],
  ] as const) {
    assert.equal("options" in briefForRequest(on, gate), false);
    assert.equal(shouldClearDummyOption(gate, env), true);
  }
  // Selama pemeriksaan berjalan opt-in tidak dibuang tetapi juga tidak terkirim.
  const checking = gateFor("staging", { key: originCheckKey("staging", url), result: "checking" });
  assert.equal(shouldClearDummyOption(checking, "staging"), false);
  assert.equal("options" in briefForRequest(on, checking), false);
  // options.submitDummyData: false tidak pernah ikut terkirim.
  assert.equal("options" in briefForRequest({ ...on, options: { submitDummyData: false } }, open), false);
});

test("toggle yang terkunci dirender nonaktif dengan alasan; panel menjelaskan batasan data dummy", () => {
  const lockedHtml = renderToStaticMarkup(createElement(DummySubmitOption, {
    gate: gateFor("production", verified), checked: true, onChange() {} }));
  assert.match(lockedHtml, /Kirim data dummy \[QA\]/);
  assert.match(lockedHtml, /<input[^>]*disabled/);
  assert.doesNotMatch(lockedHtml, /<input[^>]*checked/);
  assert.match(lockedHtml, /Production selalu read-only/);
  for (const phrase of [/\[QA\]/, /@example\.com/, /Maksimal 10 data/, /Tanpa edit atau hapus data, pembayaran, kirim email\/WA\/notifikasi, dan upload/, /staging tepercaya/]) {
    assert.match(lockedHtml, phrase);
  }
  const openHtml = renderToStaticMarkup(createElement(DummySubmitOption, { gate: gateFor("staging", verified), checked: false, onChange() {} }));
  assert.doesNotMatch(openHtml, /<input[^>]*disabled/);
  assert.doesNotMatch(openHtml, /<input[^>]*checked/);
  assert.match(openHtml, /Origin staging terverifikasi/);
  assert.match(renderToStaticMarkup(createElement(DummySubmitOption, { gate: gateFor("staging", verified), checked: true, onChange() {} })), /<input[^>]*checked/);
});

test("penolakan ORIGIN_NOT_TRUSTED pada start (422 dan 201 + error) dan pada dispatch/retry/reconcile", () => {
  const rejected = new HttpError(422, "ORIGIN_NOT_TRUSTED", ORIGIN_NOT_TRUSTED_MESSAGE);
  assert.equal(originRefusal(rejected), ORIGIN_NOT_TRUSTED_MESSAGE);
  assert.equal(originRefusal(new HttpError(403, "ORIGIN_NOT_ALLOWED", "CSRF")), null);
  assert.equal(originRefusal(new Error("x")), null);
  assert.equal(ORIGIN_NOT_TRUSTED_MESSAGE, "Origin ini tidak lagi terverifikasi sebagai staging tepercaya. Matikan opsi kirim data dummy atau hubungi operator.");
  // 201 scope_locked + not_sent + error: run tetap ada, aksi yang tersedia adalah dispatch (bukan retry).
  const started = { runId: crypto.randomUUID(), status: "scope_locked", deliveryStatus: "not_sent", replay: false,
    error: { code: "ORIGIN_NOT_TRUSTED", message: ORIGIN_NOT_TRUSTED_MESSAGE } };
  assert.equal(startRefusal(started), ORIGIN_NOT_TRUSTED_MESSAGE);
  assert.equal(startRefusal({ ...started, error: undefined }), null);
  assert.equal(startRefusal({ ...started, error: { code: "OTHER", message: "x" } }), null);
  assert.equal(dispatchAction({ status: "scope_locked", deliveryStatus: "not_sent" } as HuntRun), "dispatch");

  const run = (extra: object = {}) => ({ runId: started.runId, status: "scope_locked", deliveryStatus: "not_sent", artifact: null,
    result: null, error: null, snapshot: { startUrl: url, environmentId: "staging", focus: ["functional"], prohibitions: [], instructions: "",
      targets: [], policyVersion: "bug-hunt-policy-v2", authorization: { origin: "https://staging.contoh.id", originCheck: { status: "verified_staging" } },
      options: { submitDummyData: true } }, ...extra }) as unknown as HuntRun;
  const render = (r: HuntRun, notice?: string) => renderToStaticMarkup(createElement(BugHuntRun, { run: r, snapshot: r.snapshot,
    environmentName: "Staging", refresh() {}, refreshing: false, download() {}, downloading: false, dispatch() {}, notice }));
  const withNotice = render(run(), ORIGIN_NOT_TRUSTED_MESSAGE);
  assert.match(withNotice, /Pengiriman ditolak/);
  assert.ok(withNotice.includes(ORIGIN_NOT_TRUSTED_MESSAGE));
  assert.match(withNotice, />Kirim tugas</);
  assert.doesNotMatch(withNotice, />Ulangi pengiriman</);
  assert.doesNotMatch(withNotice, /Terkirim ke Bug Analyst/);
  assert.doesNotMatch(render(run()), /Pengiriman ditolak/);
});

test("guard kredensial: pesan standar tampil untuk pola password/token/Bearer, bukan untuk prosa biasa", () => {
  for (const bad of ["password: rahasia123", "token=abcdef", "Bearer abcdefghijklmnop1234", "cookie: sessionid=abc"]) {
    assert.equal(credentialIssue(bad), BUG_HUNT_CREDENTIALS_MESSAGE, bad);
    assert.equal(bugHuntBrief.safeParse({ environmentId: "staging", startUrl: url, prohibitions: [], focus: ["functional"], instructions: bad }).success, false);
  }
  assert.equal(credentialIssue("Jangan ubah password pengguna"), null);
  assert.equal(prohibitionCredentialIssue(["Jangan submit formulir", "token=xyz"]), BUG_HUNT_CREDENTIALS_MESSAGE);
  assert.equal(prohibitionCredentialIssue(["Jangan submit formulir"]), null);
  assert.equal(BUG_HUNT_CREDENTIALS_MESSAGE, "Jangan menulis username, password, token, atau cookie di sini. Bug Analyst memakai login yang tersimpan di sisinya.");
});

test("label mode: staging dummy submit, read-only, dan snapshot lama", () => {
  const base = { environmentId: "staging", policyVersion: "bug-hunt-policy-v2" as const,
    authorization: { origin: "https://staging.contoh.id", originCheck: { status: "verified_staging" } } };
  assert.equal(runMode({ ...base, options: { submitDummyData: true } }).label, "Staging dummy submit");
  assert.equal(runMode({ ...base }).label, "Read-only");
  const unverified = runMode({ ...base, options: { submitDummyData: true }, authorization: { origin: null, originCheck: { status: "unverified" } } });
  assert.equal(unverified.label, "Read-only");
  assert.match(unverified.reason!, /tidak terverifikasi/);
  assert.match(runMode({ ...base, environmentId: "production", options: { submitDummyData: true } }).reason!, /Production selalu read-only/);
  // Snapshot lama: policy open-readonly-v1 / read-only-v1, atau v2 tanpa authorization.
  assert.equal(runMode({ environmentId: "production", policyVersion: "open-readonly-v1" }).label, "Read-only (snapshot lama)");
  assert.equal(runMode({ environmentId: "staging", policyVersion: "read-only-v1" }).label, "Read-only (snapshot lama)");
  assert.equal(runMode({ environmentId: "staging", policyVersion: "bug-hunt-policy-v2" }).label, "Read-only (snapshot lama)");
  assert.equal(plannedMode({ options: { submitDummyData: true } }, gateFor("staging", verified), "staging").label, "Staging dummy submit");
  assert.equal(plannedMode({}, gateFor("production", verified), "production").label, "Read-only");

  const legacy = { runId: crypto.randomUUID(), status: "ready", deliveryStatus: "accepted", artifact: null, result: null, error: null,
    snapshot: { startUrl: url, environmentId: "production", focus: ["functional", "visual", "content"], prohibitions: [], instructions: "",
      targets: [], policyVersion: "open-readonly-v1" } } as unknown as HuntRun;
  const markup = renderToStaticMarkup(createElement(BugHuntRun, { run: legacy, snapshot: legacy.snapshot, environmentName: "Production",
    refresh() {}, refreshing: false, download() {}, downloading: false }));
  assert.match(markup, /Read-only \(snapshot lama\)/);
  assert.match(markup, /Fungsional, Tampilan, Konten/);
});

test("client mempertahankan policyVersion/authorization snapshot dan memanggil origin-checks dengan body kanonik", async () => {
  const original = globalThis.fetch;
  const calls: Array<{ url: string; init?: RequestInit }> = [];
  const raw = { runId: crypto.randomUUID(), status: "ready", deliveryStatus: "accepted", snapshotHash: "a".repeat(64), artifact: null, result: null, error: null,
    snapshot: { snapshotId: crypto.randomUUID(), draftId: crypto.randomUUID(), createdAt: "2026-01-01T00:00:00Z", revision: 1, targets: [],
      policyVersion: "bug-hunt-policy-v2", authorization: { origin: "https://staging.contoh.id", originCheck: { status: "verified_staging", source: "server_registry", checkedAt: "2026-01-01T00:00:00Z" } },
      brief: { startUrl: url, environmentId: "staging", focus: ["passive_security"], prohibitions: [], instructions: "", options: { submitDummyData: true } } } };
  globalThis.fetch = async (input, init) => {
    calls.push({ url: String(input), init });
    return Response.json(String(input).includes("origin-checks") ? { origin: "https://staging.contoh.id", status: "verified_staging" } : raw);
  };
  try {
    const signal = new AbortController().signal;
    const check = await bugHuntClient.originCheck(url, signal);
    assert.deepEqual(check, { origin: "https://staging.contoh.id", status: "verified_staging" });
    assert.ok(calls[0].url.endsWith("/bug-hunts/origin-checks"));
    assert.equal(calls[0].init?.method, "POST");
    assert.deepEqual(JSON.parse(String(calls[0].init?.body)), { startUrl: url });
    const loaded = await bugHuntClient.getRun(raw.runId, signal);
    assert.equal(loaded.snapshot.policyVersion, "bug-hunt-policy-v2");
    assert.equal(loaded.snapshot.authorization?.originCheck?.status, "verified_staging");
    assert.deepEqual(loaded.snapshot.options, { submitDummyData: true });
    assert.equal(runMode(loaded.snapshot).label, "Staging dummy submit");
  } finally { globalThis.fetch = original; }
});

test("copy login-gated tampil di langkah awal; warning scan server tidak ditelan; tidak ada penyimpanan kredensial", () => {
  const markup = renderToStaticMarkup(createElement(BugHuntWorkspace, {
    client: bugHuntClient, environments: [{ environmentId: "staging", name: "Staging" }] }));
  assert.ok(markup.includes("Halaman di balik login: tambahkan sebagai target manual atau gunakan QA Scan Import."));
  assert.ok(markup.includes("Jangan masukkan username, password, token, atau cookie — Bug Analyst memakai login yang tersimpan di sisinya."));
  assert.equal(LOGIN_GATED_COPY, "Halaman di balik login: tambahkan sebagai target manual atau gunakan QA Scan Import. Jangan masukkan username, password, token, atau cookie — Bug Analyst memakai login yang tersimpan di sisinya.");
  const source = readFileSync(new URL("../src/components/bug-hunt-workspace.tsx", import.meta.url), "utf8");
  assert.match(source, /scanInfo\.warnings\.map/);
  assert.match(source, /data-testid="scan-warning"/);
  assert.match(source, /scanInfo\.partial \|\| scanInfo\.warnings\.length > 0 \? "banner-warn"/);
  assert.doesNotMatch(source, /type="password"|localStorage|sessionStorage/);
});
