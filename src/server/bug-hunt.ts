import "./only";
import { randomUUID } from "node:crypto";
import {
  BUG_HUNT_FIXTURE, type BugHuntBrief, type BugHuntDraft, type BugHuntRun, type BugHuntSnapshot,
  type BugHuntStart, type BugHuntTarget,
} from "../contracts/bug-hunt";
import { assert, Fault } from "./errors";
import { scanBugHuntFixture, simulateBugHunt } from "./bug-hunt-fixtures";
import { bugHuntSha, makeFixtureReport, validateFixtureReport } from "./bug-hunt-xlsx";

const fixturePaths = new Set(["/", "/help", "/unavailable"]);
function allowedFixtureUrl(raw: string): boolean {
  const url = new URL(raw);
  return url.origin === new URL(BUG_HUNT_FIXTURE.startUrl).origin && !url.search && !url.username &&
    !url.password && fixturePaths.has(url.pathname);
}

function checkScope(brief: BugHuntBrief, targets: BugHuntTarget[]) {
  assert(brief.environmentId === BUG_HUNT_FIXTURE.environmentId && allowedFixtureUrl(brief.startUrl) &&
    !new URL(brief.startUrl).hash, 422, "SCOPE_DENIED", "Gunakan environment dan URL fixture yang terdaftar.");
  const byId = new Map(targets.map(target => [target.id, target]));
  assert(byId.size === targets.length, 422, "INVALID_TARGETS", "ID target harus unik.");
  for (const target of targets) {
    assert(allowedFixtureUrl(target.url), 422, "SCOPE_DENIED", "URL target di luar cakupan fixture.");
    const url = new URL(target.url);
    if (target.kind === "page") {
      assert(!target.parentId && !url.hash, 422, "INVALID_TARGETS", "Halaman tidak memiliki induk atau fragmen.");
      continue;
    }
    const parent = target.parentId ? byId.get(target.parentId) : undefined;
    const hash = url.hash;
    url.hash = "";
    assert(parent?.kind === "page" && new URL(parent.url).href === url.href &&
      (target.kind === "anchor" ? Boolean(hash) : !hash),
    422, "INVALID_TARGETS", "Target anak harus merujuk ke URL halaman induknya.");
  }
}

type StoredRun = {
  ownerId: string; value: BugHuntRun; fixtureKey?: string; template?: Promise<Buffer>;
  failedUploadHash?: string; failNextUpload?: boolean; bytes?: Buffer;
};

function notFound(): never {
  throw new Fault(404, "NOT_FOUND", "Sumber daya tidak tersedia.");
}

export class BugHuntFixtureStore {
  // shortcut: single-process fixture state, replace with transactional storage for live integration.
  private drafts = new Map<string, { ownerId: string; value: BugHuntDraft }>();
  private runs = new Map<string, StoredRun>();
  private keys = new Map<string, { revision: number; draftId: string; response: BugHuntStart }>();
  private artifactBytes = 0;

  createDraft(ownerId: string, brief: BugHuntBrief, targets: BugHuntTarget[]) {
    checkScope(brief, targets);
    assert(this.drafts.size < 250, 503, "FIXTURE_LIMIT", "Kapasitas draf fixture penuh.");
    const draftId = randomUUID();
    this.drafts.set(draftId, { ownerId, value: { draftId, revision: 1, brief, targets } });
    return { draftId, revision: 1 };
  }

  getDraft(ownerId: string, draftId: string): BugHuntDraft {
    const draft = this.drafts.get(draftId);
    if (!draft || draft.ownerId !== ownerId) return notFound();
    return draft.value;
  }

  private atRevision(ownerId: string, draftId: string, revision: number) {
    const draft = this.getDraft(ownerId, draftId);
    assert(draft.revision === revision, 409, "REVISION_CONFLICT", "Revisi draf sudah berubah.");
    return draft;
  }

  replaceDraft(ownerId: string, draftId: string, revision: number, brief: BugHuntBrief, targets: BugHuntTarget[]) {
    this.atRevision(ownerId, draftId, revision);
    checkScope(brief, targets);
    const value = { draftId, revision: revision + 1, brief, targets };
    this.drafts.set(draftId, { ownerId, value });
    return value;
  }

  scan(ownerId: string, draftId: string, revision: number) {
    const { brief } = this.atRevision(ownerId, draftId, revision);
    assert(new URL(brief.startUrl).pathname === "/", 422, "SCAN_UNAVAILABLE",
      "HTML fixture tidak tersedia untuk URL ini. Tambahkan target manual.");
    return scanBugHuntFixture(brief.startUrl, revision, allowedFixtureUrl);
  }

  start(ownerId: string, draftId: string, revision: number, key: string): BugHuntStart {
    this.getDraft(ownerId, draftId);
    const scopedKey = `${ownerId}:${key}`;
    const previous = this.keys.get(scopedKey);
    if (previous) {
      assert(previous.draftId === draftId && previous.revision === revision, 409,
        "IDEMPOTENCY_CONFLICT", "Kunci sudah terpakai untuk permintaan berbeda.");
      return { ...previous.response, replay: true };
    }
    const draft = this.atRevision(ownerId, draftId, revision);
    const targets = draft.targets.filter(target => target.selected);
    const selectedIds = new Set(targets.map(target => target.id));
    assert(draft.brief.focus.length && targets.length, 422, "EMPTY_SCOPE", "Pilih minimal satu fokus dan satu target.");
    assert(targets.every(target => !target.parentId || selectedIds.has(target.parentId)), 422, "INVALID_TARGETS",
      "Pilih halaman induk untuk setiap target anak.");
    assert(this.runs.size < 250, 503, "FIXTURE_LIMIT", "Kapasitas run fixture penuh.");
    const snapshot: BugHuntSnapshot = structuredClone({
      snapshotId: randomUUID(), draftId, revision, createdAt: new Date().toISOString(),
      brief: draft.brief, targets, policyVersion: "fixture-v1",
    });
    const runId = randomUUID();
    const snapshotHash = bugHuntSha(JSON.stringify(snapshot));
    const status = "handoff_pending";
    this.runs.set(runId, { ownerId, value: { runId, status, snapshot, snapshotHash, result: null, artifact: null, error: null } });
    const response = { runId, status, snapshotId: snapshot.snapshotId, snapshotHash, replay: false } as const;
    this.keys.set(scopedKey, { draftId, revision, response });
    return response;
  }

  private ownedRun(ownerId: string, runId: string): StoredRun {
    const run = this.runs.get(runId);
    if (!run || run.ownerId !== ownerId) return notFound();
    return run;
  }

  getRun(ownerId: string, runId: string) {
    return this.ownedRun(ownerId, runId).value;
  }

  fixtureResult(ownerId: string, runId: string, scenario: "one_bug" | "zero_bugs", simulateUploadFailure: boolean) {
    const run = this.ownedRun(ownerId, runId);
    const fixtureKey = JSON.stringify([scenario, simulateUploadFailure]);
    if (run.fixtureKey) {
      assert(run.fixtureKey === fixtureKey, 409, "RESULT_CONFLICT", "Hasil fixture sudah ditetapkan untuk run ini.");
      return run.value;
    }
    run.value.result = simulateBugHunt(run.value.snapshot, scenario);
    run.value.status = "report_pending";
    run.fixtureKey = fixtureKey;
    run.failNextUpload = simulateUploadFailure;
    return run.value;
  }

  async fixtureWorkbook(ownerId: string, runId: string) {
    const run = this.ownedRun(ownerId, runId);
    if (!run.value.result) return notFound();
    if (run.bytes) return run.bytes;
    run.template ??= makeFixtureReport(run.value.result.verifiedBugs);
    try { return await run.template; }
    catch (error) {
      run.template = undefined;
      throw error;
    }
  }

  async uploadReport(ownerId: string, runId: string, bytes: Buffer, sha256: string) {
    const run = this.ownedRun(ownerId, runId);
    const result = run.value.result;
    if (!result) return notFound();
    assert(bugHuntSha(bytes) === sha256, 422, "HASH_MISMATCH", "SHA-256 tidak cocok dengan file XLSX.");
    const replay = () => {
      const artifact = run.value.artifact;
      if (!artifact) return null;
      assert(artifact.sha256 === sha256 && run.bytes?.equals(bytes), 409, "ARTIFACT_CONFLICT",
        "Run sudah memiliki laporan dengan byte berbeda.");
      return { artifact, replay: true };
    };
    const accepted = replay();
    if (accepted) return accepted;
    try { await validateFixtureReport(bytes, result.verifiedBugs); }
    catch { throw new Fault(422, "INVALID_WORKBOOK", "XLSX tidak cocok dengan template atau hasil fixture."); }
    // Workbook validation yields. Check the run again before the synchronous commit.
    const concurrent = replay();
    if (concurrent) return concurrent;
    assert(!run.failedUploadHash || run.failedUploadHash === sha256, 409, "ARTIFACT_CONFLICT",
      "Ulangi upload dengan file yang sama.");
    if (run.failNextUpload || this.artifactBytes + bytes.length > 24 * 1024 * 1024) {
      run.failNextUpload = false;
      run.failedUploadHash = sha256;
      run.value.error = { code: "REPORT_UPLOAD_UNAVAILABLE", message: "Simpan laporan gagal. Ulangi upload dengan file yang sama." };
      throw new Fault(503, run.value.error.code, run.value.error.message);
    }
    const artifact = { fileName: BUG_HUNT_FIXTURE.reportName, sha256, sizeBytes: bytes.length, status: "ready" } as const;
    run.bytes = bytes;
    run.template = undefined;
    this.artifactBytes += bytes.length;
    run.value.artifact = artifact;
    run.value.status = "ready";
    run.value.error = null;
    return { artifact, replay: false };
  }

  downloadReport(ownerId: string, runId: string) {
    const run = this.ownedRun(ownerId, runId);
    if (run.value.status !== "ready" || !run.bytes) return notFound();
    return run.bytes;
  }
}
