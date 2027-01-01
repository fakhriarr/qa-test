import { handleBugHunt } from "@/server/bug-hunt-api";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const GET = handleBugHunt;
export const POST = handleBugHunt;
export const PUT = handleBugHunt;
export const DELETE = handleBugHunt;
