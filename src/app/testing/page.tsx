"use client";

import { BootstrapSessionGate } from "@/components/session-gate";
import TestingWorkspace, { loadTestingBootstrap } from "@/components/testing-workspace";

export default function TestingPage() {
  return <BootstrapSessionGate load={loadTestingBootstrap}>{(context, data) => (
    <TestingWorkspace context={context} initialData={data} />
  )}</BootstrapSessionGate>;
}
