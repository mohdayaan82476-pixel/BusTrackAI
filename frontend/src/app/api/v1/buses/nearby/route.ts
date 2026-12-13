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

const DEFAULT_RADIUS_KM = 40;

export async function GET(request: NextRequest) {
  const sp = request.nextUrl.searchParams;
  const latRaw = Number.parseFloat(sp.get("lat") ?? "");
  const lonRaw = Number.parseFloat(sp.get("lon") ?? "");
  const radiusRaw = Number.parseFloat(sp.get("radius_km") ?? "");
  const limitRaw = Number.parseInt(sp.get("limit") ?? "", 10);
  const serviceTypeRaw = sp.get("service_type")?.trim().toLowerCase() ?? "";
  const includeOutOfServiceRaw =
    sp.get("include_out_of_service")?.trim().toLowerCase() ?? "";
  const includeOutOfService =
    includeOutOfServiceRaw === "true" || includeOutOfServiceRaw === "1";
  const includeUnverifiedRaw =
    sp.get("include_unverified")?.trim().toLowerCase() ?? "";
  const includeUnverified =
    includeUnverifiedRaw === "true" || includeUnverifiedRaw === "1";

  const validCoords =
    Number.isFinite(latRaw) &&
    Number.isFinite(lonRaw) &&
    Math.abs(latRaw) <= 90 &&
    Math.abs(lonRaw) <= 180 &&
    !(latRaw === 0 && lonRaw === 0);

  const lat = validCoords ? latRaw : HYDERABAD_CENTER.lat;
  const lon = validCoords ? lonRaw : HYDERABAD_CENTER.lng;

  // Never use a 0 or missing radius; default to 40 km covering Hyderabad metro
  const radiusKm =
    Number.isFinite(radiusRaw) && radiusRaw > 0
      ? Math.min(100, Math.max(1, radiusRaw))
      : DEFAULT_RADIUS_KM;

  const limit = Number.isFinite(limitRaw)
    ? Math.min(600, Math.max(1, limitRaw))
    : 400;

  // Ignore unknown/empty/city service_type values so buses are never erroneously dropped
  const serviceType = ALLOWED_SERVICE_TYPES.has(serviceTypeRaw as ServiceType)
    ? (serviceTypeRaw as ServiceType)
    : undefined;

  try {
    const result = await queryNearbyBuses({
      lat,
      lon,
      radiusKm,
      limit,
      serviceType,
      includeOutOfService,
      includeUnverified,
    });

    if (!result.ok) {
      console.error("[API /v1/buses/nearby] Feed error:", result.error);
      return NextResponse.json(
        {
          error: "Unable to reach live transit feed",
          egressBlocked: result.egressBlocked,
          stale: false,
        },
        {
          status: 503,
          headers: { "Cache-Control": "no-store, max-age=0" },
        }
      );
    }

    return NextResponse.json(result.buses, {
      headers: {
        "Cache-Control": "no-store, max-age=0",
        "X-Transit-Pipeline-Counts": JSON.stringify(result.counts),
        ...(result.stale ? { "X-Transit-Stale": "true" } : {}),
      },
    });
  } catch (err) {
    console.error(
      "[API /v1/buses/nearby] Unhandled error:",
      err instanceof Error ? err.message : String(err)
    );
    return NextResponse.json(
      {
        error: "Unable to query live buses",
        stale: false,
      },
      {
        status: 503,
        headers: { "Cache-Control": "no-store, max-age=0" },
      }
    );
  }
}
