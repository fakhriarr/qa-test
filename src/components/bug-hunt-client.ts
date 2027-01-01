import type { ScanCommand, ScanUpdate } from "@/contracts/hunt-scan";
import { API_ROOT, type SessionResponse } from "@/contracts";
import type {
  BugHuntBrief, BugHuntDraft, BugHuntResult, BugHuntRun, BugHuntScan, BugHuntStart, BugHuntTarget,
  BugHuntProductionRun, BugHuntProductionStart, BugHuntProductionResult, BugHuntRunList, BugHuntDispatchResponse,
  BugHuntSnapshot, BugHuntRunSummary, BugHuntRunSummaryList,
} from "@/contracts/bug-hunt";
import type { BugHuntRunBootstrap } from "@/contracts/bootstrap";
import type { BugHuntProofDelete, BugHuntProofDeleteResult, BugHuntProofList } from "@/contracts/bug-hunt-proofs";
import { apiRequest, downloadDeliverable, HttpError } from "@/components/api-client";
import type { CredentialEnvelope } from "@/components/bug-hunt-credential";

export type Brief = BugHuntBrief;
export type Target = BugHuntTarget;
export type Focus = Brief["focus"][number];
export type TargetKind = Target["kind"];
export type HuntEnvironment = { environmentId: string; name: string };
export type Draft = BugHuntDraft;
export type Scan = BugHuntScan;
// Flattened run snapshot. policyVersion/authorization exist only on snapshots read back from the server.
export type Snapshot = Brief & {
  targets: Target[];
  policyVersion?: BugHuntSnapshot["policyVersion"];
  authorization?: BugHuntSnapshot["authorization"];
};
export type RunStart = BugHuntStart | BugHuntProductionStart;
export type RunStatus = BugHuntRun["status"] | BugHuntProductionRun["status"] | "inspecting" | "result_received";
export type HuntResult = BugHuntResult;
// The display uses a flattened snapshot and supports the intermediate states of the standalone UI fixture.
export type HuntRun = Omit<BugHuntRun, "snapshot" | "status" | "snapshotHash" | "result"> & {
  status: RunStatus;
  snapshot: Snapshot;
  result: BugHuntResult | BugHuntProductionResult | null;
  deliveryStatus?: BugHuntProductionRun["deliveryStatus"];
};
export type RunCursor = BugHuntRunList["nextCursor"];
export type DispatchAction = "dispatch" | "retry" | "reconcile";
export type ListedHuntRun = Omit<BugHuntProductionRun, "snapshot"> & { snapshot: Snapshot };
export type RunList = { runs: ListedHuntRun[]; nextCursor: RunCursor };
type HistoryList = { runs: (BugHuntRunSummary | ListedHuntRun)[]; nextCursor: RunCursor };
export type RunDetails = Pick<BugHuntRunBootstrap, "user"> & { run: HuntRun; proofs?: BugHuntRunBootstrap["proofs"] };

export function runListFields(run: BugHuntRunSummary | HuntRun) {
  if (!("snapshot" in run)) return run;
  const { startUrl, environmentId, policyVersion, targets } = run.snapshot;
  return { startUrl, environmentId, policyVersion, targetCount: targets.length };
}
export type BugHuntProofClient = {
  list(runId: string, signal: AbortSignal): Promise<BugHuntProofList>;
  deleteOne(runId: string, publicId: string, signal: AbortSignal): Promise<BugHuntProofDelete>;
  deleteAll(runId: string, signal: AbortSignal): Promise<BugHuntProofDeleteResult>;
};

export interface BugHuntClient {
  createDraft(body: Pick<Draft, "brief" | "targets">, signal: AbortSignal): Promise<Pick<Draft, "draftId" | "revision">>;
  getDraft(id: string, signal: AbortSignal): Promise<Draft>;
  saveDraft(id: string, body: Omit<Draft, "draftId">, signal: AbortSignal): Promise<Pick<Draft, "revision">>;
  deepScan?(id: string, command: ScanCommand, signal: AbortSignal): Promise<ScanUpdate | Scan>;
  scan(id: string, revision: number, signal: AbortSignal): Promise<Scan>;
  startRun(id: string, revision: number, key: string, signal: AbortSignal, credential?: CredentialEnvelope): Promise<RunStart>;
  getRun(id: string, signal: AbortSignal): Promise<HuntRun>;
  getRunBootstrap?(id: string, signal: AbortSignal): Promise<RunDetails>;
  listRuns?(cursor: RunCursor, signal: AbortSignal, limit?: number): Promise<RunList>;
  listRunSummaries?(cursor: RunCursor, signal: AbortSignal, limit?: number): Promise<HistoryList>;
  proofs?: BugHuntProofClient;
  dispatch?(id: string, action: DispatchAction, signal: AbortSignal, credential?: CredentialEnvelope): Promise<BugHuntDispatchResponse>;
  download(id: string, signal: AbortSignal): Promise<void>;
}

const root = "/bug-hunts";
const draftPath = (id: string) => `${root}/drafts/${encodeURIComponent(id)}`;
const runPath = (id: string) => `${root}/runs/${encodeURIComponent(id)}`;
const proofsPath = (runId: string) => `${runPath(runId)}/proofs`;
function displayRun<Run extends BugHuntRun | BugHuntProductionRun>(run: Run): Omit<Run, "snapshot"> & { snapshot: Snapshot } {
  const { brief, targets, policyVersion, authorization } = run.snapshot;
  return { ...run, snapshot: { ...brief, targets, policyVersion, ...(authorization ? { authorization } : {}) } };
}
export const bugHuntClient: BugHuntClient & Required<Pick<BugHuntClient, "listRuns" | "listRunSummaries" | "getRunBootstrap" | "proofs">> = {
  createDraft: (body, signal) => apiRequest(`${root}/drafts`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
    signal,
  }),
  getDraft: (id, signal) => apiRequest(draftPath(id), { signal }),
  saveDraft: (id, body, signal) => apiRequest(draftPath(id), {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
    signal,
  }),
  deepScan: (id, command, signal) => apiRequest(`${draftPath(id)}/scans`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(command),
    signal,
  }),
  scan: (id, revision, signal) => apiRequest(`${draftPath(id)}/scans`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ revision }),
    signal,
  }),
  startRun: (id, revision, key, signal, credential) => apiRequest(`${draftPath(id)}/runs`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "Idempotency-Key": key },
    body: JSON.stringify(credential ? { revision, credential } : { revision }),
    signal,
  }),
  async getRun(id, signal) {
    return displayRun(await apiRequest<BugHuntRun | BugHuntProductionRun>(runPath(id), { signal }));
  },
  async getRunBootstrap(id, signal) {
    try {
      const data = await apiRequest<BugHuntRunBootstrap>(`${runPath(id)}/bootstrap`, { signal });
      return { ...data, run: displayRun(data.run) };
    } catch (error) {
      if (signal.aborted || !(error instanceof HttpError) || error.status < 500 || error.code === "SETUP_REQUIRED") throw error;
      // The bootstrap can fail on the proof query even when the report is available.
      const { user } = await apiRequest<SessionResponse>("/auth/session", { signal });
      return { user, run: await bugHuntClient.getRun(id, signal) };
    }
  },
  async listRunSummaries(cursor, signal, limit = 20) {
    const query = new URLSearchParams({ view: "summary", limit: String(limit), ...(cursor ?? {}) });
    const page = await apiRequest<BugHuntRunSummaryList | BugHuntRunList>(`${root}/runs?${query}`, { signal });
    return { ...page, runs: page.runs.map(run => "snapshot" in run ? displayRun(run) : run) };
  },
  async listRuns(cursor, signal, limit = 20) {
    const query = new URLSearchParams({ limit: String(limit), ...(cursor ?? {}) });
    const page = await apiRequest<BugHuntRunList>(`${root}/runs?${query}`, { signal });
    return { ...page, runs: page.runs.map(run => displayRun(run)) };
  },
  proofs: {
    list: (runId, signal) => apiRequest(proofsPath(runId), { signal }),
    deleteOne: (runId, publicId, signal) => apiRequest(`${proofsPath(runId)}/${encodeURIComponent(publicId)}`, {
      method: "DELETE", signal,
    }),
    deleteAll: (runId, signal) => apiRequest(proofsPath(runId), { method: "DELETE", signal }),
  },
  dispatch: (id, action, signal, credential) => apiRequest(`${runPath(id)}/${action}`, {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify(credential ? { credential } : {}), signal,
  }),
  download: (id, signal) => downloadDeliverable(`${API_ROOT}${runPath(id)}/report.xlsx`, "Bug Report.xlsx", signal),
};
