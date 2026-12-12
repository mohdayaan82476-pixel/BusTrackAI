import { NextRequest, NextResponse } from "next/server";
import { queryTripPlan } from "@/lib/server/transitQueries";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

export async function GET(request: NextRequest) {
  const sp = request.nextUrl.searchParams;
  const fromQuery = sp.get("from") ?? "";
  const toQuery = sp.get("to") ?? "";
  const fromLatRaw = Number.parseFloat(sp.get("from_lat") ?? "");
  const fromLonRaw = Number.parseFloat(sp.get("from_lon") ?? "");
  const limitRaw = Number.parseInt(sp.get("limit") ?? "", 10);

  const limit = Number.isFinite(limitRaw)
    ? Math.min(15, Math.max(1, limitRaw))
    : 6;

  const plan = await queryTripPlan({
    fromQuery,
    toQuery,
    fromLat: Number.isFinite(fromLatRaw) ? fromLatRaw : undefined,
    fromLon: Number.isFinite(fromLonRaw) ? fromLonRaw : undefined,
    limit,
  });

  return NextResponse.json(plan, {
    headers: { "Cache-Control": "no-store, max-age=0" },
  });
}
