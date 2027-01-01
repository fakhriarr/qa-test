import assert from "node:assert/strict";
import { once } from "node:events";
import { readFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { after, before, describe, test, type TestContext } from "node:test";
import { build } from "esbuild";
import { chromium, type Browser, type Route } from "playwright-core";
import { bugHuntToRow } from "../src/components/dashboard-activity";
import type { BugHuntProductionRun, BugHuntRunSummary } from "../src/contracts/bug-hunt";
import type { ExistingTestCaseVersionOption } from "../src/contracts/testing";

const user = { id: "test-owner", email: "owner@example.test" };
const first = "11111111-1111-4111-8111-111111111111";
const second = "22222222-2222-4222-8222-222222222222";
const createdAt = "2026-12-29T00:00:00Z";
const summary: BugHuntRunSummary = {
  runId: second, startUrl: "https://project.example/", status: "ready", createdAt, updatedAt: createdAt,
  environmentId: "staging", targetCount: 7, policyVersion: "bug-hunt-policy-v3",
};
function detail(runId: string): BugHuntProductionRun {
  return {
    runId, status: "ready", createdAt, updatedAt: createdAt, result: null, error: null,
    version: 3, deliveryStatus: "accepted", snapshotHash: "a".repeat(64),
    artifact: { status: "ready", fileName: "Bug Report.xlsx", sizeBytes: 123, sha256: "b".repeat(64) },
    snapshot: { policyVersion: summary.policyVersion, targets: [], snapshotId: first, draftId: second, revision: 1, createdAt, brief: {
      startUrl: summary.startUrl, environmentId: "staging", focus: ["functional"], instructions: "", prohibitions: [],
    } },
  };
}
const option: ExistingTestCaseVersionOption = {
  jobId: first, deliverableId: second, versionId: first, fileName: "test-case.xlsx", targetUrl: summary.startUrl,
  sizeBytes: 123, sha256: "a".repeat(64), versionNumber: 1, readyAt: createdAt, isActive: true, documentStatus: "final",
};
const overview = "/api/v1/overview/bootstrap";
const testing = "/api/v1/testing/bootstrap";
const runList = "/api/v1/bug-hunts/runs";
const runBootstrap = `${runList}/${first}/bootstrap`;
const proof = { publicId: "proof-id", bugId: "BUG-001", publicUrl: null, mimeType: "image/png", sizeBytes: 68,
  createdAt, readyAt: null, state: "pending" };

test("maps summary runs and old list rows, and disables prefetch through the activity link", () => {
  const row = bugHuntToRow(summary);
  assert.equal(row.href, `/bug-hunt?runId=${second}`);
  assert.equal(row.subtitle, "staging · 7 target");
  const old = detail(second);
  assert.equal(bugHuntToRow({ ...old, snapshot: { ...old.snapshot.brief, targets: old.snapshot.targets } }).subtitle, "staging · 0 target");
  assert.match(readFileSync("src/components/dashboard-activity-table.tsx", "utf8"), /<ButtonLink[^>]*href=\{row\.href\} prefetch=\{false\}/);
  assert.match(readFileSync("src/components/affect/button-link.tsx", "utf8"), /<Link[^>]*prefetch=\{prefetch\}/);
});

// The same optional Chromium executable used by the proof-panel browser suite.
const executablePath = process.env.QA_TEST_PROOF_UI_CHROMIUM;
describe("dashboard bootstrap in Chromium", { skip: !executablePath }, () => {
  let browser: Browser;
  let server: Server;
  let origin: string;

  before(async () => {
    const { outputFiles } = await build({
      bundle: true, write: false, jsx: "automatic", define: { "process.env.NODE_ENV": '"production"' },
      stdin: { loader: "tsx", resolveDir: process.cwd(), contents: `
        import { useState } from "react";
        import { createRoot } from "react-dom/client";
        import { AppRouterContext } from "next/dist/shared/lib/app-router-context.shared-runtime";
        import Overview from "./src/app/page";
        import Testing from "./src/app/testing/page";
        import { ConnectedBugHuntWorkspace } from "./src/components/bug-hunt-workspace";
        import SessionGate, { DashboardSessionProvider } from "./src/components/session-gate";
        function App() {
          const [url, setUrl] = useState(location.href);
          const page = new URL(url);
          const navigate = path => { history.pushState({}, "", path); setUrl(location.href); };
          return <AppRouterContext.Provider value={{ push: navigate, replace: navigate, prefetch() {} }}>
            <button onClick={() => navigate("/legacy")}>Ke halaman dengan sesi biasa</button>
            <button onClick={() => navigate("/testing")}>Ke Testing tanpa muat ulang</button>
            <DashboardSessionProvider>
              {page.pathname === "/testing" ? <Testing /> : page.pathname === "/bug-hunt" ? (
                <ConnectedBugHuntWorkspace environments={[{environmentId:"staging",name:"Staging"}]} fixture={false}
                  initialRunId={page.searchParams.get("runId") ?? undefined} />
              ) : page.pathname === "/legacy" ? <SessionGate>{context => <h1>Sesi biasa {context.user.email}</h1>}</SessionGate>
                : page.pathname === "/login" ? <h1>Halaman login</h1> : <Overview />}
            </DashboardSessionProvider>
          </AppRouterContext.Provider>;
        }
        createRoot(document.getElementById("root")).render(<App />);
      ` },
    });
    server = createServer((request, response) => {
      if (request.url === "/app.js") {
        response.writeHead(200, { "Content-Type": "text/javascript" }).end(outputFiles[0].contents);
      } else {
        response.writeHead(200, { "Content-Type": "text/html" })
          .end('<!doctype html><meta charset=utf-8><div id="root"></div>' +
            '<script>globalThis.process = { env: { NODE_ENV: "production" } };</script><script src="/app.js"></script>');
      }
    }).listen(0, "127.0.0.1");
    await once(server, "listening");
    origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    browser = await chromium.launch({ executablePath });
  });

  after(async () => {
    await browser?.close();
    server?.close();
  });

  async function open(t: TestContext, path: string, handler?: (route: Route, url: URL) => Promise<boolean>) {
    const page = await browser.newPage({ viewport: { width: 1100, height: 900 } });
    page.setDefaultTimeout(5000);
    t.after(() => page.close());
    const requests: string[] = [];
    await page.route("**/api/v1/**", async route => {
      const url = new URL(route.request().url());
      requests.push(`${route.request().method()} ${url.pathname}${url.search}`);
      if (await handler?.(route, url)) return;
      if (url.pathname === overview) return route.fulfill({ json: { user, jobs: [], drafts: [], runs: null, bugHuntRuns: [summary] } });
      if (url.pathname === testing) return route.fulfill({ json: { user, environments: [], runs: [], bugDrafts: [], catalog: {
        selectedEnvironmentId: "synthetic_fixture", scenarios: [], stagingScenarios: [], existingSources: [option],
      } } });
      if (url.pathname === runBootstrap) return route.fulfill({ json: { user, run: detail(first), proofs: [proof] } });
      if (url.pathname === runList) return route.fulfill({ json: { runs: [summary], nextCursor: null } });
      if (url.pathname === `${runList}/${second}`) return route.fulfill({ json: detail(second) });
      if (url.pathname.endsWith("/proofs")) return route.fulfill({ json: { proofs: [] } });
      if (url.pathname === "/api/v1/auth/session") return route.fulfill({ json: { user } });
      if (url.pathname === "/api/v1/auth/logout") return route.fulfill({ json: { signedOut: true } });
      return route.fulfill({ status: 422, json: { error: { code: "INVALID_WORKBOOK", message: "Preview fixture" } } });
    });
    await page.goto(`${origin}${path}`);
    return { page, requests };
  }

  test("loads Overview once, displays the summary and shares the session on navigation", async t => {
    const { page, requests } = await open(t, "/");
    await page.getByText(summary.startUrl, { exact: true }).waitFor();
    await page.getByText("staging · 7 target").waitFor();
    await page.getByText(/Riwayat Automation Testing belum dapat dimuat/).waitFor();
    assert.deepEqual(requests, [`GET ${overview}`]);
    await page.getByRole("button", { name: "Ke halaman dengan sesi biasa" }).click();
    await page.getByRole("heading", { name: `Sesi biasa ${user.email}` }).waitFor();
    assert.deepEqual(requests, [`GET ${overview}`]);
    await page.getByRole("button", { name: "Ke Testing tanpa muat ulang" }).click();
    await page.getByRole("heading", { name: "Jalankan Sesi Automation" }).waitFor();
    assert.deepEqual(requests, [`GET ${overview}`, `GET ${testing}`]);
  });

  test("opens Testing with no preview until a selection or a valid explicit link", async t => {
    const previews = ["POST /api/v1/testing/preview", "POST /api/v1/testing/workbooks/preview"];
    const { page, requests } = await open(t, "/testing");
    await page.getByText("Pilih versi Test Case", { exact: true }).waitFor();
    assert.deepEqual(requests, [`GET ${testing}`]);
    await page.locator("#testing-existing-version").click();
    await page.getByRole("option", { name: /test-case\.xlsx/ }).click();
    await page.getByText("Pratinjau workbook XLSX gagal.").waitFor();
    assert.deepEqual(requests.slice(1).sort(), previews);
    const path = `/testing?source=job_version&jobId=${option.jobId}&deliverableId=${option.deliverableId}&versionId=${option.versionId}`;
    const invalid = await open(t, path.replace(`versionId=${option.versionId}`, `versionId=${second}`));
    await invalid.page.getByText("Pilih versi Test Case", { exact: true }).waitFor();
    assert.deepEqual(invalid.requests, [`GET ${testing}`]);
    const linked = await open(t, path);
    await linked.page.getByText("Pratinjau workbook XLSX gagal.").waitFor();
    assert.deepEqual(linked.requests.slice(1).sort(), previews);
    assert.equal(linked.requests[0], `GET ${testing}`);
  });

  test("keeps the report accessible when a proof failure breaks the run bootstrap", async t => {
    const { page, requests } = await open(t, `/bug-hunt?runId=${first}`, async (route, url) => {
      if (url.pathname === `${runList}/${first}`) {
        await route.fulfill({ json: detail(first) });
      } else if (url.pathname === runBootstrap || url.pathname === `${runList}/${first}/proofs`) {
        await route.fulfill({ status: 503, json: { error: { code: "PROOF_STORAGE_UNAVAILABLE", message: "Fixture proof error" } } });
      } else return false;
      return true;
    });
    await page.getByText(/Gagal memuat daftar gambar bukti/).waitFor();
    assert.equal(await page.getByRole("button", { name: "Unduh XLSX" }).isEnabled(), true);
    assert.deepEqual(requests, [`GET ${runBootstrap}`, "GET /api/v1/auth/session", `GET ${runList}/${first}`, `GET ${runList}/${first}/proofs`]);
  });

  test("seeds linked run proofs, then fetches summary history on demand and fresh proofs on a run change", async t => {
    const { page, requests } = await open(t, `/bug-hunt?runId=${first}`);
    await page.getByText("BUG-001").waitFor();
    const sections = await page.locator("main section > h2, main section > .panel-head h2").allTextContents();
    assert.ok(sections.indexOf("Cakupan terkunci") >= 0 && sections.indexOf("Gambar bukti per bug") > sections.indexOf("Cakupan terkunci"));
    assert.deepEqual(requests, [`GET ${runBootstrap}`]);
    await page.getByRole("button", { name: "Muat ulang gambar" }).click();
    await page.getByText("Belum ada gambar bukti.").waitFor();
    await page.getByRole("button", { name: "Riwayat Hunting" }).click();
    await page.getByText("7 target").waitFor();
    assert.deepEqual(requests.slice(1), [`GET ${runList}/${first}/proofs`, `GET ${runList}?view=summary&limit=20`]);
    await page.getByRole("button", { name: "Buka detail" }).click();
    await page.getByText("Belum ada gambar bukti.").waitFor();
    assert.deepEqual(requests.slice(3), [`GET ${runList}/${second}`, `GET ${runList}/${second}/proofs`]);
  });

  test("redirects a 401 to login and displays the unauthorized screen for 403", async t => {
    for (const status of [401, 403]) {
      const { page, requests } = await open(t, "/", async (route, url) => {
        if (url.pathname !== overview) return false;
        await route.fulfill({ status, json: { error: { code: status === 401 ? "AUTH_REQUIRED" : "FORBIDDEN", message: "Fixture auth" } } });
        return true;
      });
      if (status === 401) await page.waitForURL(`${origin}/login`);
      else await page.getByRole("heading", { name: "Akses belum diizinkan" }).waitFor();
      assert.deepEqual(requests, [`GET ${overview}`]);
      assert.equal(await page.getByRole("heading", { name: "Overview" }).count(), 0);
    }
  });

  test("uses the session endpoint for direct legacy entry and ignores a bootstrap response after navigation", async t => {
    const legacy = await open(t, "/legacy");
    await legacy.page.getByRole("heading", { name: `Sesi biasa ${user.email}` }).waitFor();
    assert.deepEqual(legacy.requests, ["GET /api/v1/auth/session"]);
    let release!: () => void;
    const held = new Promise<void>(resolve => { release = resolve; });
    t.after(release);
    const { page, requests } = await open(t, `/bug-hunt?runId=${first}`, async (route, url) => {
      if (url.pathname !== runBootstrap) return false;
      await held;
      await route.fulfill({ json: { user, run: detail(first), proofs: [proof] } });
      return true;
    });
    await page.getByRole("status", { name: "Memuat detail Bug Hunt…" }).waitFor();
    assert.equal(await page.getByRole("button", { name: "Draf baru" }).isDisabled(), true);
    const failed = page.waitForEvent("requestfailed", request => request.url() === `${origin}${runBootstrap}`);
    await page.getByRole("button", { name: "Ke Testing tanpa muat ulang" }).click();
    await failed;
    release();
    await page.getByRole("heading", { name: "Jalankan Sesi Automation" }).waitFor();
    assert.deepEqual(requests, [`GET ${runBootstrap}`, `GET ${testing}`]);
    assert.equal(await page.getByText("BUG-001").count(), 0);
  });

  test("logout aborts a pending reload and removes authenticated content", async t => {
    let release!: () => void;
    let started!: () => void;
    const held = new Promise<void>(resolve => { release = resolve; });
    const reloading = new Promise<void>(resolve => { started = resolve; });
    t.after(release);
    let count = 0;
    const { page, requests } = await open(t, "/", async (route, url) => {
      if (url.pathname !== overview || ++count === 1) return false;
      started();
      await held;
      await route.fulfill({ json: { user, drafts: [], jobs: [], runs: [], bugHuntRuns: [summary] } });
      return true;
    });
    await page.getByText(summary.startUrl, { exact: true }).waitFor();
    await page.getByRole("button", { name: "Muat ulang daftar" }).click();
    await reloading;
    const failed = page.waitForEvent("requestfailed", request => request.url() === `${origin}${overview}`);
    await page.getByRole("button", { name: "Keluar" }).click();
    await failed;
    release();
    await page.waitForURL(`${origin}/login`);
    await page.getByRole("heading", { name: "Halaman login" }).waitFor();
    assert.deepEqual(requests, [`GET ${overview}`, `GET ${overview}`, "POST /api/v1/auth/logout"]);
    assert.equal(await page.getByText(summary.startUrl, { exact: true }).count(), 0);
  });
});
