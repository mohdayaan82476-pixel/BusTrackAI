import { NextResponse } from "next/server";
import { queryAnalyticsOverview } from "@/lib/server/transitQueries";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

export async function GET() {
  const overview = await queryAnalyticsOverview();
  return NextResponse.json(overview, {
    headers: { "Cache-Control": "no-store, max-age=0" },
  });
}
