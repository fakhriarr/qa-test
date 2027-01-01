import { handlePublicBugHuntProof } from "@/server/bug-hunt-proofs";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const GET = handlePublicBugHuntProof;
export const HEAD = handlePublicBugHuntProof;
