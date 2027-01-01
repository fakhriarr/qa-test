import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { after, before, describe, test, type TestContext } from "node:test";
import { build } from "esbuild";
import { chromium, type Browser, type Page, type Route } from "playwright-core";
import { HttpError } from "../src/components/api-client";
import { bugHuntClient } from "../src/components/bug-hunt-client";
import type { BugHuntProof, BugHuntProofDeleteResult } from "../src/contracts/bug-hunt-proofs";

const failed = { publicId: "pending-id", bugId: "BUG-002", code: "PROOF_DELETE_FAILED" } as const;
const allFailed: BugHuntProofDeleteResult = { deletedCount: 0, failed: [failed] };
const deleteFault = (details?: BugHuntProofDeleteResult) => ({ error: { code: "PROOF_DELETE_FAILED", details } });

test("proof client forwards the owner paths, abort signal, 207 result and 503 details", async t => {
  const partial = { deletedCount: 1, failed: [failed] };
  const listPath = "/api/v1/bug-hunts/runs/run%2Fid/proofs";
  let bulkRequests = 0;
  const fetchMock = t.mock.method(globalThis, "fetch", async (path: string, init?: RequestInit) => {
    if (init?.method !== "DELETE") return Response.json({ proofs: [] });
    if (path !== listPath) return Response.json({ deleted: true });
    return ++bulkRequests === 1 ? Response.json(partial, { status: 207 }) : Response.json(deleteFault(allFailed), { status: 503 });
  });
  const signal = new AbortController().signal;
  const client = bugHuntClient.proofs;
  assert.deepEqual(await client.list("run/id", signal), { proofs: [] });
  assert.deepEqual(await client.deleteOne("run/id", "proof/id", signal), { deleted: true });
  assert.deepEqual(await client.deleteAll("run/id", signal), partial);
  await assert.rejects(client.deleteAll("run/id", signal), error => {
    assert.ok(error instanceof HttpError);
    assert.equal(error.status, 503);
    assert.equal(error.code, "PROOF_DELETE_FAILED");
    assert.deepEqual(error.details, allFailed);
    return true;
  });
  assert.deepEqual(fetchMock.mock.calls.map(({ arguments: [path, init] }) => [path, init?.method]), [
    [listPath, undefined], [`${listPath}/proof%2Fid`, "DELETE"], [listPath, "DELETE"], [listPath, "DELETE"],
  ]);
  assert.ok(fetchMock.mock.calls.every(({ arguments: [, init] }) => init?.signal === signal && init.body === undefined));
});

// Set QA_TEST_PROOF_UI_CHROMIUM to a local Chromium executable to run these browser tests.
const executablePath = process.env.QA_TEST_PROOF_UI_CHROMIUM;
const runsPath = "/api/v1/bug-hunts/runs";
const listPath = `${runsPath}/first/proofs`;
const createdAt = "2026-12-29T00:00:00.000Z";
const ready: BugHuntProof = {
  publicId: "ready-id", bugId: "BUG-001", publicUrl: null, mimeType: "image/png", sizeBytes: 68,
  createdAt, readyAt: createdAt, state: "ready",
};
const pending: BugHuntProof = { ...ready, publicId: failed.publicId, bugId: failed.bugId, readyAt: null, state: "pending" };
const deleting: BugHuntProof = { ...pending, publicId: "deleting-id", bugId: "BUG-003", state: "deleting" };

function run(runId: string) {
  return {
    runId, status: "ready", createdAt, updatedAt: createdAt, result: null, error: null,
    artifact: { status: "ready", fileName: "Bug Report.xlsx", sizeBytes: 123, sha256: "a".repeat(64) },
    snapshot: { policyVersion: "open-readonly-v1", targets: [], brief: {
      startUrl: `https://${runId}.example.com/`, environmentId: "staging", focus: ["functional"], instructions: "", prohibitions: [],
    } },
  };
}

const panel = (page: Page) => page.getByRole("region", { name: "Gambar bukti per bug" });
const row = (page: Page, bugId: string) => panel(page).getByRole("list", { name: "Daftar gambar bukti" }).getByRole("listitem")
  .filter({ has: page.getByText(bugId, { exact: true }) });

describe("persistent run proof panel in the browser", { skip: !executablePath }, () => {
  let browser: Browser;
  let server: Server;
  let origin: string;

  before(async () => {
    const { outputFiles } = await build({
      bundle: true, write: false, jsx: "automatic", define: { "process.env.NODE_ENV": '"production"' },
      stdin: { loader: "tsx", resolveDir: process.cwd(), contents: `
        import { createRoot } from "react-dom/client";
        import BugHuntWorkspace from "./src/components/bug-hunt-workspace";
        import { bugHuntClient } from "./src/components/bug-hunt-client";
        const mode = new URLSearchParams(location.search).get("mode");
        const client = mode === "legacy" ? { ...bugHuntClient, proofs: undefined } : bugHuntClient;
        createRoot(document.getElementById("root")).render(<BugHuntWorkspace client={client} fixture={mode === "fixture"}
          environments={[{ environmentId: "staging", name: "Staging" }]} initialRunId="first" />);
      ` },
    });
    server = createServer((request, response) => {
      if (request.url === "/app.js") {
        response.writeHead(200, { "Content-Type": "text/javascript" }).end(outputFiles[0].contents);
      } else if (request.url === "/proof/ready-id") {
        response.writeHead(200, { "Content-Type": "image/png" }).end(Buffer.from(
          "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a41cAAAAASUVORK5CYII=", "base64"));
      } else {
        response.writeHead(200, { "Content-Type": "text/html" })
          .end("<!doctype html><meta charset=utf-8><div id=root></div>" +
            '<script>globalThis.process = { env: { NODE_ENV: "production" } };</script><script src=/app.js></script>');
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

  async function open(t: TestContext, proofs: (route: Route, path: string) => Promise<void>, mode = "owner") {
    const page = await browser.newPage({ viewport: { width: 390, height: 844 } });
    t.after(() => page.close());
    const errors: Error[] = [];
    page.on("pageerror", error => errors.push(error));
    page.setDefaultTimeout(5000);
    await page.route("**/api/v1/bug-hunts/**", async route => {
      const { pathname } = new URL(route.request().url());
      if (pathname === runsPath) return route.fulfill({ json: { runs: [run("first"), run("second")], nextCursor: null } });
      if (pathname.includes("/proofs")) return proofs(route, pathname);
      return route.fulfill({ json: run(pathname.split("/").at(-1)!) });
    });
    await page.goto(`${origin}/?mode=${mode}`);
    await page.getByRole("button", { name: "Unduh XLSX" }).waitFor().catch(error => {
      throw errors.length ? new AggregateError(errors, errors.map(item => item.message).join("\n")) : error;
    });
    return page;
  }

  async function confirmAction(page: Page, trigger: ReturnType<Page["getByRole"]>, accept: boolean, question: string) {
    const dialogPromise = page.waitForEvent("dialog");
    const click = trigger.click();
    const dialog = await dialogPromise;
    const message = dialog.message();
    await (accept ? dialog.accept() : dialog.dismiss());
    await click;
    assert.ok(message.includes(question));
    assert.match(message, /Tautan yang sudah disalin ke laporan tidak akan bisa dibuka lagi \(404\)/);
  }

  test("renders native thumbnails and public controls only for ready proofs, with clipboard feedback", async t => {
    const publicUrl = `${origin}/proof/ready-id`;
    const page = await open(t, route => route.fulfill({ json: { proofs: [{ ...ready, publicUrl }, pending, deleting] } }));
    await page.context().grantPermissions(["clipboard-read", "clipboard-write"]);
    await panel(page).getByText("Siapa pun yang punya link bisa melihat gambar ini.").waitFor();
    const readyRow = row(page, ready.bugId);
    const image = readyRow.getByRole("img", { name: `Bukti bug ${ready.bugId}` });
    assert.equal(await image.getAttribute("src"), publicUrl);
    assert.equal(await image.getAttribute("loading"), "lazy");
    assert.equal(await image.getAttribute("referrerpolicy"), "no-referrer");
    const link = readyRow.getByRole("link", { name: /Buka gambar/ });
    assert.equal(await link.getAttribute("href"), publicUrl);
    assert.equal(await link.getAttribute("target"), "_blank");
    assert.equal(await link.getAttribute("rel"), "noopener noreferrer");
    const [opened] = await Promise.all([page.waitForEvent("popup"), link.click()]);
    await opened.waitForURL(publicUrl);
    await opened.close();
    await readyRow.getByRole("button", { name: /Salin link/ }).click();
    await readyRow.getByRole("status").getByText("Link disalin.").waitFor();
    assert.equal(await page.evaluate(() => navigator.clipboard.readText()), publicUrl);

    await row(page, pending.bugId).getByText("Unggahan belum selesai").waitFor();
    await row(page, pending.bugId).getByRole("button", { name: /^Hapus gambar/ }).waitFor();
    await row(page, deleting.bugId).getByText("Penghapusan belum selesai").waitFor();
    await row(page, deleting.bugId).getByRole("button", { name: /^Coba hapus lagi/ }).waitFor();
    for (const proof of [pending, deleting]) {
      assert.equal(await row(page, proof.bugId).locator("img, a").count(), 0);
      assert.equal(await row(page, proof.bugId).getByRole("button", { name: /Salin link/ }).count(), 0);
    }
  });

  test("confirms both delete scopes and reloads around single 503, partial 207, all-failed 503 and success", async t => {
    const calls: string[] = [];
    let remaining = [ready, pending, deleting];
    let bulkStatus = 207;
    const page = await open(t, async (route, path) => {
      const method = route.request().method();
      calls.push(`${method} ${path}`);
      if (method === "GET") return route.fulfill({ json: { proofs: remaining } });
      if (path !== listPath) return route.fulfill({ status: 503, json: deleteFault() });
      if (bulkStatus === 503) return route.fulfill({ status: 503, json: deleteFault(allFailed) });
      if (bulkStatus === 207) {
        remaining = [{ ...pending, state: "deleting" }];
        return route.fulfill({ status: 207, json: { deletedCount: 2, failed: [failed] } });
      }
      remaining = [];
      return route.fulfill({ json: { deletedCount: 1, failed: [] } });
    });
    const removeOne = row(page, ready.bugId).getByRole("button", { name: /^Hapus gambar/ });
    const removeAll = panel(page).getByRole("button", { name: "Hapus semua gambar" });
    const reload = panel(page).getByRole("button", { name: "Muat ulang gambar" });
    const get = `GET ${listPath}`;
    await confirmAction(page, removeOne, false, `Hapus gambar bukti ${ready.bugId}?`);
    await confirmAction(page, removeAll, false, "Hapus semua gambar bukti pada run ini?");
    assert.deepEqual(calls, [get]);

    await confirmAction(page, removeOne, true, ready.bugId);
    await panel(page).getByRole("alert").getByText(`Gambar bukti ${ready.bugId} gagal dihapus.`, { exact: false }).waitFor();
    await removeOne.waitFor();
    assert.deepEqual(calls, [get, `DELETE ${listPath}/${ready.publicId}`, get]);

    await confirmAction(page, removeAll, true, "Hapus semua");
    await panel(page).getByRole("alert").getByText("2 gambar terhapus. 1 gambar gagal dihapus.").waitFor();
    await panel(page).getByRole("list", { name: "Gambar yang gagal dihapus" }).getByText(pending.bugId).waitFor();
    await row(page, pending.bugId).getByText("Penghapusan belum selesai").waitFor();
    assert.equal(await row(page, ready.bugId).count(), 0);

    bulkStatus = 503;
    await confirmAction(page, removeAll, true, "Hapus semua");
    await panel(page).getByRole("alert").getByText("0 gambar terhapus. 1 gambar gagal dihapus.").waitFor();
    await panel(page).getByRole("list", { name: "Gambar yang gagal dihapus" }).getByText(pending.bugId).waitFor();
    await row(page, pending.bugId).waitFor();

    bulkStatus = 200;
    await confirmAction(page, removeAll, true, "Hapus semua");
    await panel(page).getByText("1 gambar terhapus.").waitFor();
    await panel(page).getByText("Belum ada gambar bukti.").waitFor();
    await reload.click();
    await panel(page).getByText("Belum ada gambar bukti.").waitFor();
    assert.deepEqual(calls.slice(3), [`DELETE ${listPath}`, get, `DELETE ${listPath}`, get, `DELETE ${listPath}`, get, get]);
  });

  test("keeps the report usable during proof loading, leaves an old request behind on run change and retries list errors", async t => {
    let release!: () => void;
    const held = new Promise<void>(resolve => { release = resolve; });
    let secondRequest = 0;
    const page = await open(t, async (route, path) => {
      if (path === listPath) {
        await held;
        return route.fulfill({ json: { proofs: [ready] } });
      }
      if (++secondRequest === 1) return route.fulfill({ status: 503, json: {} });
      return route.fulfill({ json: { proofs: [pending] } });
    });
    t.after(release);
    await panel(page).getByText("Memuat gambar bukti…").waitFor();
    assert.equal(await page.getByRole("button", { name: "Unduh XLSX" }).isEnabled(), true);
    const aborted = page.waitForEvent("requestfailed", request => request.url() === `${origin}${listPath}`);
    await page.getByRole("button", { name: "Riwayat Hunting" }).click();
    await aborted;
    await page.getByRole("listitem").filter({ hasText: "https://second.example.com/" }).getByRole("button", { name: "Buka detail" }).click();
    await panel(page).getByRole("alert").getByText(/Gagal memuat daftar gambar bukti/).waitFor();
    assert.equal(await page.getByRole("button", { name: "Unduh XLSX" }).isEnabled(), true);
    release();
    await panel(page).getByRole("button", { name: "Muat ulang gambar" }).click();
    await row(page, pending.bugId).waitFor();
    assert.equal(await row(page, ready.bugId).count(), 0);
  });

  test("fixture and legacy clients render the report without mounting or fetching a proof panel", async t => {
    for (const mode of ["fixture", "legacy"]) {
      let requests = 0;
      const page = await open(t, route => { requests++; return route.fulfill({ json: { proofs: [] } }); }, mode);
      assert.equal(await panel(page).count(), 0);
      assert.equal(await page.getByRole("button", { name: "Unduh XLSX" }).isEnabled(), true);
      assert.equal(requests, 0);
    }
  });
});
