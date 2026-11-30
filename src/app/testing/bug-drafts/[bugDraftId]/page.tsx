"use client";

import { useParams } from "next/navigation";
import SessionGate from "@/components/session-gate";
import BugDraftDetail from "@/components/bug-draft-detail";

export default function BugDraftPage() {
  const params = useParams<{ bugDraftId: string }>();
  const bugDraftId = Array.isArray(params.bugDraftId) ? params.bugDraftId[0] : params.bugDraftId;
  return <SessionGate>{context => <BugDraftDetail bugDraftId={bugDraftId} context={context} />}</SessionGate>;
}
