import { NextRequest, NextResponse } from "next/server";
import { listCrowdReports } from "@/lib/server/transitQueries";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

export async function GET(
  _request: NextRequest,
  context: { params: Promise<{ busId: string[] }> }
) {
  const { busId: segments } = await context.params;
  const decodedBusId = segments.map((s) => decodeURIComponent(s)).join("/");
  return NextResponse.json(listCrowdReports(decodedBusId), {
    headers: { "Cache-Control": "no-store, max-age=0" },
  });
}
