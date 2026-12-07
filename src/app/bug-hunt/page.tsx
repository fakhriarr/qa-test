import { ConnectedBugHuntWorkspace } from "@/components/bug-hunt-workspace";
import { BUG_HUNT_ENVIRONMENTS, BUG_HUNT_FIXTURE } from "@/contracts/bug-hunt";

export default function BugHuntPage() {
  const fixture = process.env.NODE_ENV === "development" && process.env.QA_BUG_HUNT_FIXTURE === "1";
  const names = { development: "Development", staging: "Staging", production: "Production", other: "Lainnya" };
  const environments = fixture ? [{ environmentId: BUG_HUNT_FIXTURE.environmentId, name: "Staging fixture" }]
    : BUG_HUNT_ENVIRONMENTS.map(environmentId => ({ environmentId, name: names[environmentId] }));
  return <ConnectedBugHuntWorkspace environments={environments} fixture={fixture} />;
}
