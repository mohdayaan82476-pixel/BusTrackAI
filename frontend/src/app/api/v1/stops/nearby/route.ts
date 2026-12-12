import { NextRequest, NextResponse } from "next/server";
import { HYDERABAD_CENTER } from "@/lib/server/etaEngine";
import { queryNearbyStops } from "@/lib/server/transitQueries";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

export async function GET(request: NextRequest) {
  const sp = request.nextUrl.searchParams;
  const latRaw = Number.parseFloat(sp.get("lat") ?? "");
  const lonRaw = Number.parseFloat(sp.get("lon") ?? "");
  const radiusRaw = Number.parseFloat(sp.get("radius_m") ?? "");
  const limitRaw = Number.parseInt(sp.get("limit") ?? "", 10);

  const lat = Number.isFinite(latRaw) ? latRaw : HYDERABAD_CENTER.lat;
  const lon = Number.isFinite(lonRaw) ? lonRaw : HYDERABAD_CENTER.lng;
  const radiusM = Number.isFinite(radiusRaw)
    ? Math.min(10_000, Math.max(100, radiusRaw))
    : 500;
  const limit = Number.isFinite(limitRaw)
    ? Math.min(25, Math.max(1, limitRaw))
    : 6;

  const stops = await queryNearbyStops({ lat, lon, radiusM, limit });
  return NextResponse.json(stops, {
    headers: { "Cache-Control": "no-store, max-age=0" },
  });
}
