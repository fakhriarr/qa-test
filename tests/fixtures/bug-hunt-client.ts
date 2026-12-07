import type { BugHuntClient, Draft, HuntResult, HuntRun, RunStart, Snapshot, Target } from "../../src/components/bug-hunt-client";
import { BUG_HUNT_FIXTURE, BUG_HUNT_ZERO_MESSAGE } from "../../src/contracts/bug-hunt";

export type FixtureScenario = "partial" | "scan-error" | "zero";
export const fixtureEnvironment = { environmentId: BUG_HUNT_FIXTURE.environmentId, name: "Staging fixture" };
export const fixtureUrl = BUG_HUNT_FIXTURE.startUrl;
const fixtureOrigin = new URL(fixtureUrl).origin;

function fixtureTargets(url: string): Target[] {
  const page = crypto.randomUUID();
  return [
    { id: page, kind: "page", parentId: null, label: "Beranda", url, locator: null, source: "scan", selected: true },
    { id: crypto.randomUUID(), kind: "anchor", parentId: page, label: "Tentang kami", url: new URL("#tentang", url).href, locator: "#tentang", source: "scan", selected: true },
    { id: crypto.randomUUID(), kind: "section", parentId: page, label: "Hero", url, locator: "main > section:first-child", source: "scan", selected: true },
    { id: crypto.randomUUID(), kind: "popup_trigger", parentId: page, label: "Contact Us", url, locator: "button[data-contact]", source: "scan", selected: true },
  ];
}

function fixtureResult(snapshot: Snapshot, scenario: FixtureScenario): HuntResult {
  const first = snapshot.targets[0];
  return {
    mode: "fixture",
    resultVersion: 1,
    summaryMessage: scenario === "zero" ? BUG_HUNT_ZERO_MESSAGE : null,
    targets: snapshot.targets.map((target, index) => {
      if (scenario !== "zero" && index === 1) return { targetId: target.id, status: "skipped", reason: "Interaksi di luar larangan yang disetujui untuk skenario contoh." };
      if (scenario !== "zero" && index === 2) return { targetId: target.id, status: "blocked", reason: "Konten contoh memerlukan akses tambahan." };
      return { targetId: target.id, status: "checked", reason: null };
    }),
    nextRunSuggestions: scenario === "zero" ? [] : [{ label: "Bantuan", url: `${fixtureUrl}help`, reason: "Halaman contoh ditemukan setelah cakupan dikunci." }],
    needsConfirmation: scenario === "zero" ? [] : [{
      targetId: first.id, question: "Apakah judul halaman boleh berbeda dari judul menu?", evidence: "Catatan markup fixture.",
    }],
    verifiedBugs: scenario === "zero" ? [] : [{
      bugId: "fixture-001", targetId: first.id, title: "Label bantuan terpotong",
      steps: "Buka beranda contoh pada viewport sempit.", actual: "Teks label berakhir di tengah kata.",
      expected: "Label tampil lengkap.", evidence: "Data simulasi dari fixture.",
    }],
  };
}

async function digest(content: ArrayBuffer) {
  const bytes = await crypto.subtle.digest("SHA-256", content);
  return Array.from(new Uint8Array(bytes), byte => byte.toString(16).padStart(2, "0")).join("");
}

export function createBugHuntFixture(
  scenario: FixtureScenario,
  workbook: (result: HuntResult) => Promise<Blob>,
  fault = (_status: number, _code: string, message: string) => new Error(message),
): BugHuntClient {
  let draft: Draft | null = null;
  let run: {
    start: RunStart; key: string; revision: number; snapshot: Snapshot; result: HuntResult; reads: number;
    output?: { file: Blob; artifact: NonNullable<HuntRun["artifact"]> };
  } | null = null;

  function getDraft(id: string) {
    if (!draft || draft.draftId !== id) throw fault(404, "NOT_FOUND", "Draf fixture tidak ditemukan.");
    return draft;
  }

  function verifyRevision(id: string, revision: number) {
    const data = getDraft(id);
    if (revision !== data.revision) throw fault(409, "REVISION_CONFLICT", "Revisi draf fixture sudah berubah.");
    return data;
  }

  function getRun(id: string) {
    if (!run || run.start.runId !== id) throw fault(404, "NOT_FOUND", "Run fixture tidak ditemukan.");
    return run;
  }

  function verifyScope(data: Pick<Draft, "brief" | "targets">) {
    if (data.brief.environmentId !== fixtureEnvironment.environmentId ||
      [data.brief.startUrl, ...data.targets.map(target => target.url)].some(value => {
        const url = new URL(value);
        return url.origin !== fixtureOrigin || !["/", "/help", "/unavailable"].includes(url.pathname);
      })) {
      throw fault(422, "TARGET_DENIED", `Fixture hanya memakai URL yang diizinkan di ${fixtureUrl}.`);
    }
  }

  return {
    async createDraft(data, signal) {
      signal.throwIfAborted();
      verifyScope(data);
      draft = { ...structuredClone(data), draftId: crypto.randomUUID(), revision: 1 };
      return { draftId: draft.draftId, revision: draft.revision };
    },
    async getDraft(id, signal) {
      signal.throwIfAborted();
      return structuredClone(getDraft(id));
    },
    async saveDraft(id, data, signal) {
      signal.throwIfAborted();
      const current = verifyRevision(id, data.revision);
      verifyScope(data);
      draft = { ...structuredClone(data), draftId: id, revision: current.revision + 1 };
      return { revision: draft.revision };
    },
    async scan(id, revision, signal) {
      signal.throwIfAborted();
      const current = verifyRevision(id, revision);
      if (scenario === "scan-error" || new URL(current.brief.startUrl).pathname === "/unavailable") {
        throw fault(422, "SCAN_UNAVAILABLE", "Halaman contoh tidak dapat dibaca.");
      }
      const targets = fixtureTargets(current.brief.startUrl);
      return structuredClone({
        scanId: crypto.randomUUID(), revision: current.revision, targets, partial: scenario === "partial",
        warnings: scenario === "partial" ? ["Konten yang dirender JavaScript belum terinventarisasi dalam fixture."] : [],
      });
    },
    async startRun(id, revision, key, signal) {
      signal.throwIfAborted();
      if (run?.key === key) {
        if (revision !== run.revision) throw fault(409, "IDEMPOTENCY_CONFLICT", "Kunci sudah dipakai untuk revisi lain.");
        return { ...run.start, replay: true };
      }
      const current = verifyRevision(id, revision);
      const targets = current.targets.filter(target => target.selected);
      if (!targets.length || !current.brief.focus.length) throw fault(422, "INVALID_SCOPE", "Pilih target dan fokus.");
      const snapshot = structuredClone({ ...current.brief, targets });
      const start: RunStart = {
        runId: crypto.randomUUID(), status: "handoff_pending", snapshotId: crypto.randomUUID(), replay: false,
        snapshotHash: await digest(new TextEncoder().encode(JSON.stringify(snapshot)).buffer),
      };
      signal.throwIfAborted();
      run = { start, key, revision, snapshot, result: fixtureResult(snapshot, scenario), reads: 0 };
      return start;
    },
    async getRun(id, signal) {
      signal.throwIfAborted();
      const current = getRun(id);
      const stage = current.reads++;
      let status: HuntRun["status"] = "ready";
      if (stage === 0) status = "handoff_pending";
      if (stage === 1) status = "dispatched";
      if (stage === 2) status = "inspecting";
      if (stage === 3) status = "result_received";
      if (stage === 4) status = "report_pending";
      if (status === "ready" && !current.output) {
        const file = await workbook(current.result);
        current.output = { file, artifact: { status: "ready", fileName: BUG_HUNT_FIXTURE.reportName, sha256: await digest(await file.arrayBuffer()), sizeBytes: file.size } };
      }
      signal.throwIfAborted();
      return structuredClone({
        runId: id, status, snapshot: current.snapshot, result: stage >= 3 ? current.result : null,
        artifact: current.output?.artifact ?? null,
        error: status === "report_pending" && scenario !== "zero"
          ? { code: "REPORT_UPLOAD_UNAVAILABLE", message: "Penyimpanan fixture gagal sementara." } : null,
      });
    },
    async download(id, signal) {
      signal.throwIfAborted();
      const current = getRun(id);
      if (!current.output) throw fault(404, "NOT_FOUND", "Laporan fixture belum siap.");
      const url = URL.createObjectURL(current.output.file);
      const link = document.createElement("a");
      link.href = url;
      link.download = "Bug Report.fixture.xlsx";
      document.body.append(link);
      link.click();
      link.remove();
      window.setTimeout(() => URL.revokeObjectURL(url), 30_000);
    },
  };
}
