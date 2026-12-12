import { NextRequest, NextResponse } from "next/server";
import { ServiceType } from "@/types/transit";
import { HYDERABAD_CENTER } from "@/lib/server/etaEngine";
import { queryNearbyBuses } from "@/lib/server/transitQueries";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

const ALLOWED_SERVICE_TYPES = new Set<ServiceType>([
  "pushpak",
  "express",
  "ordinary",
]);

export async function GET(request: NextRequest) {
  const sp = request.nextUrl.searchParams;
  const latRaw = Number.parseFloat(sp.get("lat") ?? "");
  const lonRaw = Number.parseFloat(sp.get("lon") ?? "");
  const radiusRaw = Number.parseFloat(sp.get("radius_km") ?? "");
  const limitRaw = Number.parseInt(sp.get("limit") ?? "", 10);
  const serviceTypeRaw = sp.get("service_type")?.trim().toLowerCase() ?? "";

  const lat = Number.isFinite(latRaw) ? latRaw : HYDERABAD_CENTER.lat;
  const lon = Number.isFinite(lonRaw) ? lonRaw : HYDERABAD_CENTER.lng;
  const radiusKm = Number.isFinite(radiusRaw)
    ? Math.min(80, Math.max(0.5, radiusRaw))
    : 8;
  const limit = Number.isFinite(limitRaw)
    ? Math.min(200, Math.max(1, limitRaw))
    : 100;
  const serviceType = ALLOWED_SERVICE_TYPES.has(serviceTypeRaw as ServiceType)
    ? (serviceTypeRaw as ServiceType)
    : undefined;

  const result = await queryNearbyBuses({
    lat,
    lon,
    radiusKm,
    limit,
    serviceType,
  });

  if (!result.ok) {
    return NextResponse.json(
      { error: "Unable to reach live TGSRTC feed", detail: result.error, stale: false },
      {
        status: 503,
        headers: { "Cache-Control": "no-store, max-age=0" },
      }
    );
  }

  return NextResponse.json(result.buses, {
    headers: {
      "Cache-Control": "no-store, max-age=0",
      ...(result.stale ? { "X-Transit-Stale": "true" } : {}),
    },
  });
}
