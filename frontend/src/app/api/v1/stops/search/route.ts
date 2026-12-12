import { NextRequest, NextResponse } from "next/server";
import { querySearchStops } from "@/lib/server/transitQueries";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

export async function GET(request: NextRequest) {
  const sp = request.nextUrl.searchParams;
  const q = sp.get("q") ?? "";
  const limitRaw = Number.parseInt(sp.get("limit") ?? "", 10);
  const latRaw = Number.parseFloat(sp.get("lat") ?? "");
  const lonRaw = Number.parseFloat(sp.get("lon") ?? "");

  const limit = Number.isFinite(limitRaw)
    ? Math.min(25, Math.max(1, limitRaw))
    : 8;

  const stops = await querySearchStops({
    q,
    limit,
    lat: Number.isFinite(latRaw) ? latRaw : undefined,
    lon: Number.isFinite(lonRaw) ? lonRaw : undefined,
  });

  return NextResponse.json(stops, {
    headers: { "Cache-Control": "no-store, max-age=0" },
  });
}
