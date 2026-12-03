"use client";

import SessionGate from "@/components/session-gate";
import TestCaseReview from "@/components/test-case-review";

export default function TestCaseReviewPage() {
  return <SessionGate>{context => <TestCaseReview context={context} />}</SessionGate>;
}
