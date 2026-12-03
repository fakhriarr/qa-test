import { z } from "zod";
import { uuidSchema } from "./index";

export const reviewVersionSource = {
  sourceKind: z.literal("job_version"),
  jobId: uuidSchema,
  deliverableId: uuidSchema,
  versionId: uuidSchema,
};
export const reviewTarget = z.string().trim().min(1).max(512);
export const reviewApproval = {
  reviewToken: z.string().min(1).max(32_768),
  approvedIds: z.array(z.string().regex(/^[0-9a-f]{24}$/u)).min(1).max(12),
};

export type ReviewProposal = {
  id: string;
  kind: "navigation" | "search" | "required_field";
  title: string;
  evidence: string;
  reason: string;
  steps: string;
  expected: string;
};
export type WorkbookReviewResponse = {
  engine: "local_rules";
  agentExecuted: false;
  status: "reviewed" | "page_unreadable";
  targetUrl: string;
  fileName: string;
  fileSha256: string;
  caseCount: number;
  proposals: ReviewProposal[];
  limitations: string[];
  reviewToken: string | null;
  expiresAt: string | null;
};
