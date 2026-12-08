import { handleScanImport } from "@/server/scan-import";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const GET = handleScanImport;
export const POST = handleScanImport;
export const OPTIONS = handleScanImport;