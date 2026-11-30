"use client";

import { useParams } from "next/navigation";
import SessionGate from "@/components/session-gate";
import TestingRunDetail from "@/components/testing-run-detail";

export default function TestingRunPage() {
  const params = useParams<{ runId: string }>();
  const runId = Array.isArray(params.runId) ? params.runId[0] : params.runId;
  return <SessionGate>{context => <TestingRunDetail runId={runId} context={context} />}</SessionGate>;
}
