"use client";

import SessionGate from "@/components/session-gate";
import TestingWorkspace from "@/components/testing-workspace";

export default function TestingPage() {
  return <SessionGate>{context => <TestingWorkspace context={context} />}</SessionGate>;
}
