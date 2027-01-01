import type { Job, SessionUser } from "./index";
import type { BugHuntProductionRun, BugHuntRunSummary } from "./bug-hunt";
import type { BugHuntProof } from "./bug-hunt-proofs";
import type { Draft } from "./requests";
import type { BugReportDraft, RegisteredTestEnvironment, TestingCatalogResponse, TestingRun } from "./testing";

export type OverviewBootstrap = {
  user: SessionUser;
  drafts: Draft[];
  jobs: Job[];
  runs: TestingRun[] | null;
  bugHuntRuns: BugHuntRunSummary[] | null;
};

export type TestingBootstrap = {
  user: SessionUser;
  environments: RegisteredTestEnvironment[];
  bugDrafts: BugReportDraft[];
  runs: TestingRun[];
  catalog: Omit<TestingCatalogResponse, "environments">;
};

export type BugHuntRunBootstrap = {
  user: SessionUser;
  run: BugHuntProductionRun;
  proofs: BugHuntProof[];
};
