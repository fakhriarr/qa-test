import { ConnectedBugHuntWorkspace } from "@/components/bug-hunt-workspace";
import { uuidSchema } from "@/contracts";
import { BUG_HUNT_ENVIRONMENTS, BUG_HUNT_FIXTURE } from "@/contracts/bug-hunt";
import { readBugHuntCredentialConfig } from "@/server/config";

export default async function BugHuntPage({ searchParams }: { searchParams: Promise<{ runId?: string | string[] }> }) {
  const fixture = process.env.NODE_ENV === "development" && process.env.QA_BUG_HUNT_FIXTURE === "1";
  const runId = uuidSchema.safeParse((await searchParams).runId);
  const handoff = fixture ? null : readBugHuntCredentialConfig();
  const names = { development: "Development", staging: "Staging", production: "Production", other: "Lainnya" };
  const environments = fixture ? [{ environmentId: BUG_HUNT_FIXTURE.environmentId, name: "Staging fixture" }]
    : BUG_HUNT_ENVIRONMENTS.map(environmentId => ({ environmentId, name: names[environmentId] }));
  const credentialHandoff = handoff ? { enabled: true as const, publicKey: handoff.publicKey, keyId: handoff.keyId } : null;
  return <ConnectedBugHuntWorkspace environments={environments} fixture={fixture} initialRunId={!fixture && runId.success ? runId.data : undefined}
    credentialHandoff={credentialHandoff} />;
}
