import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { bugHuntClient, type HuntRun } from "../src/components/bug-hunt-client";
import {
  briefForRequest, credentialIssue, focusDescription, focusLabel, focuses, LOGIN_GATED_COPY,
  plannedMode, prohibitionCredentialIssue, runMode,
} from "../src/components/bug-hunt-policy";
import BugHuntRun from "../src/components/bug-hunt-run";
import BugHuntWorkspace from "../src/components/bug-hunt-workspace";
import { BUG_HUNT_CREDENTIALS_MESSAGE, BUG_HUNT_FOCUS, bugHuntBrief } from "../src/contracts/bug-hunt";

const url = "https://staging.contoh.id/";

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

test("label mode: kirim form data uji untuk non-production, read-only untuk production, dan snapshot lama", () => {
  for (const environmentId of ["development", "staging", "other"]) {
    assert.deepEqual(plannedMode(environmentId), { kind: "dummy_submit", label: "Kirim form data uji", reason: null }, environmentId);
    assert.deepEqual(runMode({ environmentId, policyVersion: "bug-hunt-policy-v3" }),
      { kind: "dummy_submit", label: "Kirim form data uji", reason: null }, environmentId);
  }
  const production = plannedMode("production");
  assert.equal(production.kind, "readonly");
  assert.equal(production.label, "Read-only");
  assert.equal(production.reason, "Production selalu read-only.");
  assert.deepEqual(runMode({ environmentId: "production", policyVersion: "bug-hunt-policy-v3" }),
    { kind: "readonly", label: "Read-only", reason: "Production selalu read-only." });
  // Snapshot lama tidak bergantung pada bentuk authorization: cukup policyVersion-nya.
  for (const policyVersion of ["open-readonly-v1", "read-only-v1", "bug-hunt-policy-v2"]) {
    assert.equal(runMode({ environmentId: "staging", policyVersion }).label, "Read-only (snapshot lama)", policyVersion);
  }
  assert.equal(runMode({ environmentId: "staging", policyVersion: "open-readonly-v1" }).reason, "Run dibuat sebelum mode kirim form data uji tersedia; selalu read-only.");

  const legacy = { runId: crypto.randomUUID(), status: "ready", deliveryStatus: "accepted", artifact: null, result: null, error: null,
    snapshot: { startUrl: url, environmentId: "production", focus: ["functional", "visual", "content"], prohibitions: [], instructions: "",
      targets: [], policyVersion: "open-readonly-v1" } } as unknown as HuntRun;
  const markup = renderToStaticMarkup(createElement(BugHuntRun, { run: legacy, snapshot: legacy.snapshot, environmentName: "Production",
    refresh() {}, refreshing: false, download() {}, downloading: false }));
  assert.match(markup, /Read-only \(snapshot lama\)/);
  assert.match(markup, /Fungsional, Tampilan, Konten/);
  assert.doesNotMatch(markup, /Kirim form data uji/);
});

test("payload brief tidak pernah membawa options.submitDummyData, termasuk sisa draf lama", () => {
  const base = { environmentId: "staging", startUrl: url, prohibitions: [], instructions: "", focus: ["functional" as const] };
  assert.deepEqual(briefForRequest(base), base);
  for (const stale of [
    { ...base, options: { submitDummyData: true } },
    { ...base, options: { submitDummyData: false } },
    { ...base, options: undefined },
  ]) {
    assert.equal("options" in briefForRequest(stale), false);
  }
});

test("workspace tidak lagi menampilkan toggle data dummy atau status origin", () => {
  const markup = renderToStaticMarkup(createElement(BugHuntWorkspace, {
    client: bugHuntClient, environments: [{ environmentId: "staging", name: "Staging" }] }));
  for (const phrase of [
    "Kirim data dummy [QA]",
    "Origin belum terverifikasi",
    "Origin staging terverifikasi",
    "Memeriksa origin…",
    "Origin tidak dapat diperiksa",
    "Hanya untuk staging tepercaya",
  ]) {
    assert.equal(markup.includes(phrase), false, phrase);
  }

  const workspace = readFileSync(new URL("../src/components/bug-hunt-workspace.tsx", import.meta.url), "utf8");
  for (const pattern of [/originCheck/, /origin-checks/, /ORIGIN_NOT_TRUSTED/, /submitDummyData/, /DummySubmitOption/, /dummySubmitGate/]) {
    assert.doesNotMatch(workspace, pattern);
  }
  const policy = readFileSync(new URL("../src/components/bug-hunt-policy.ts", import.meta.url), "utf8");
  for (const pattern of [/originCheck/, /dummySubmitGate/, /DUMMY_SUBMIT_RULES/, /ORIGIN_NOT_TRUSTED/]) {
    assert.doesNotMatch(policy, pattern);
  }
  const policyUi = readFileSync(new URL("../src/components/bug-hunt-policy-ui.tsx", import.meta.url), "utf8");
  for (const pattern of [/DummySubmitOption/, /originLabel/, /DUMMY_SUBMIT_RULES/]) {
    assert.doesNotMatch(policyUi, pattern);
  }
  const client = readFileSync(new URL("../src/components/bug-hunt-client.ts", import.meta.url), "utf8");
  for (const pattern of [/originCheck/, /origin-checks/]) {
    assert.doesNotMatch(client, pattern);
  }
});

test("penolakan generik tetap ditampilkan; tidak ada copy khusus izin origin", () => {
  const run = { runId: crypto.randomUUID(), status: "scope_locked", deliveryStatus: "not_sent", artifact: null,
    result: null, error: { code: "WEBHOOK_REJECTED", message: "Layanan menolak pengiriman ini." },
    snapshot: { startUrl: url, environmentId: "staging", focus: ["functional"], prohibitions: [], instructions: "",
      targets: [], policyVersion: "bug-hunt-policy-v2" } } as unknown as HuntRun;
  const markup = renderToStaticMarkup(createElement(BugHuntRun, { run, snapshot: run.snapshot, environmentName: "Staging",
    refresh() {}, refreshing: false, download() {}, downloading: false, dispatch() {} }));
  assert.match(markup, /Proses hunting tertunda/);
  assert.ok(markup.includes("Layanan menolak pengiriman ini."));
  assert.doesNotMatch(markup, /Origin ini tidak lagi terverifikasi/);
  assert.match(markup, />Kirim tugas</);
  assert.doesNotMatch(markup, /Terkirim ke Bug Analyst/);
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

test("client membaca run tanpa memanggil origin-checks dan mempertahankan policyVersion snapshot", async () => {
  const original = globalThis.fetch;
  const calls: Array<{ url: string; init?: RequestInit }> = [];
  const raw = { runId: crypto.randomUUID(), status: "ready", deliveryStatus: "accepted", snapshotHash: "a".repeat(64), artifact: null, result: null, error: null,
    snapshot: { snapshotId: crypto.randomUUID(), draftId: crypto.randomUUID(), createdAt: "2026-01-01T00:00:00Z", revision: 1, targets: [],
      policyVersion: "bug-hunt-policy-v3", authorization: { origin: "https://staging.contoh.id", mode: "dummy_submit" },
      brief: { startUrl: url, environmentId: "staging", focus: ["passive_security"], prohibitions: [], instructions: "" } } };
  globalThis.fetch = async (input, init) => {
    calls.push({ url: String(input), init });
    return Response.json(raw);
  };
  try {
    const signal = new AbortController().signal;
    const loaded = await bugHuntClient.getRun(raw.runId, signal);
    assert.equal(calls.length, 1);
    assert.ok(!calls[0].url.includes("origin-checks"));
    assert.ok(calls[0].url.includes(`/bug-hunts/runs/${raw.runId}`));
    assert.equal(loaded.snapshot.policyVersion, "bug-hunt-policy-v3");
    assert.equal(loaded.snapshot.authorization?.origin, "https://staging.contoh.id");
    assert.equal(runMode(loaded.snapshot).label, "Kirim form data uji");
  } finally { globalThis.fetch = original; }
});

test("copy login-gated tampil di langkah awal; warning scan server tidak ditelan; tidak ada penyimpanan kredensial", () => {
  const markup = renderToStaticMarkup(createElement(BugHuntWorkspace, {
    client: bugHuntClient, environments: [{ environmentId: "staging", name: "Staging" }] }));
  assert.ok(markup.includes(LOGIN_GATED_COPY));
  assert.match(markup, /Scan target/);
  // Netral untuk kedua kondisi flag: tidak menjanjikan formulir login Deep Scan selalu muncul.
  assert.match(LOGIN_GATED_COPY, /jika formulir login muncul saat scan, isi di sana; sesi ditutup saat scan selesai/);
  assert.match(LOGIN_GATED_COPY, /Jika tidak, tambahkan target manual atau gunakan QA Scan Import/);
  assert.match(LOGIN_GATED_COPY, /Jangan masukkan username, password, token, atau cookie ke draf atau target manual/);
  assert.doesNotMatch(LOGIN_GATED_COPY, /khusus Deep Scan|formulir login selalu|selalu muncul/);
  const source = readFileSync(new URL("../src/components/bug-hunt-workspace.tsx", import.meta.url), "utf8");
  assert.match(source, /scanInfo\.warnings\.map/);
  assert.match(source, /data-testid="scan-warning"/);
  assert.match(source, /scanInfo\.partial \|\| scanInfo\.warnings\.length > 0 \? "banner-warn"/);
  assert.doesNotMatch(source, /type="password"|localStorage|sessionStorage/);
});
