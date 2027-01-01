import "./only";
import type { SupabaseClient } from "@supabase/supabase-js";
import type { SessionUser } from "../contracts";
import type { OverviewBootstrap, TestingBootstrap } from "../contracts/bootstrap";
import { BugHuntPersistentStore } from "./bug-hunt-persistence";
import { Fault } from "./errors";
import { listDrafts } from "./requests";
import { Store } from "./store";
import { getTestingCatalog, listBugReportDrafts, listTestingRunRows } from "./testing";

// Overview still shows drafts and jobs when either activity feed is unavailable.
function optionalFeed<T>(promise: Promise<T>): Promise<T | null> {
  return promise.catch(error => {
    if (error instanceof Fault && [401, 403].includes(error.status)) throw error;
    return null;
  });
}

export async function overviewBootstrap(client: SupabaseClient, user: SessionUser): Promise<OverviewBootstrap> {
  const [drafts, jobs, runs, hunt] = await Promise.all([
    listDrafts(client),
    new Store(client).list(),
    optionalFeed(listTestingRunRows(client)),
    optionalFeed(new BugHuntPersistentStore(client).listRunSummaries(user.id, { limit: 50 })),
  ]);
  return { user, drafts, jobs, runs, bugHuntRuns: hunt?.runs ?? null };
}

export async function testingBootstrap(client: SupabaseClient, user: SessionUser): Promise<TestingBootstrap> {
  // The catalog already reads environments. Load run rows directly to reuse that one lookup.
  const [{ environments, ...catalog }, { bugDrafts }, runs] = await Promise.all([
    getTestingCatalog(client),
    listBugReportDrafts(client),
    listTestingRunRows(client),
  ]);
  return { user, environments, bugDrafts, runs, catalog };
}
