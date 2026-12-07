import { handleBugHuntCallback } from "@/server/bug-hunt-api";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const POST = handleBugHuntCallback;
